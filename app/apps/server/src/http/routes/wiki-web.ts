import { Hono } from "hono";
import type { Context } from "hono";
import { googleEnabled, microsoftEnabled } from "../../auth/auth.js";
import { BRAND_NAME } from "../../brand.js";
import { config } from "../../config.js";
import { pool } from "../../db/pool.js";
import { replacementOp, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault, readsWholeVault } from "../../permissions/vault-docs.js";
import { renderNoteHtml } from "../../render/note-html.js";
import { FONT_FACE_CSS } from "../fonts.js";
import { esc } from "../pages.js";
import { getSession } from "../session.js";
import { noteTitle } from "./public-links.js";

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface WikiNoteRow {
  id: string;
  doc_id: string;
  vault_id: string;
  vault_name: string;
  org_id: string;
  org_name: string;
  title: string | null;
  rel_path: string;
  updated_at: string | Date;
  encrypted: boolean;
}

export interface WikiLinkEdge {
  from_doc: string;
  to_title: string;
}

export interface FrontmatterProp {
  key: string;
  value: string;
}

export interface OutlineItem {
  level: number;
  text: string;
  id: string;
}

export interface FolderNode {
  kind: "folder";
  name: string;
  path: string;
  children: TreeNode[];
}

export interface FileNode {
  kind: "file";
  name: string;
  note: WikiNoteRow;
}

export type TreeNode = FolderNode | FileNode;

/** Allow only relative `/wiki` redirects (never external URLs or protocol-relative `//`). */
export function safeNextPath(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s || !s.startsWith("/wiki") || s.startsWith("//") || s.includes("\\")) return "/wiki";
  return s;
}

export function noteStem(relPath: string): string {
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).trim();
}

/** Higher score = closer match. 0 means no match. */
export function scoreNoteMatch(
  rawQuery: string,
  note: Pick<WikiNoteRow, "title" | "rel_path">,
): number {
  const q = rawQuery.trim().normalize("NFC").toLowerCase();
  if (!q) return 0;
  const qNoSpace = q.replace(/\s+/g, "");
  const stem = noteStem(note.rel_path).normalize("NFC").toLowerCase();
  const stemNoSpace = stem.replace(/\s+/g, "");
  const stemBase = stem.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const title = (note.title ?? "").trim().normalize("NFC").toLowerCase();
  const titleNoSpace = title.replace(/\s+/g, "");
  const rel = note.rel_path.normalize("NFC").toLowerCase();

  if (stem === q || stemNoSpace === qNoSpace) return 100;
  if (stemBase === q) return 95;
  if (title === q || titleNoSpace === qNoSpace) return 90;
  if (stem.startsWith(q) || stemNoSpace.startsWith(qNoSpace)) return 75;
  if (title.startsWith(q) || titleNoSpace.startsWith(qNoSpace)) return 65;
  if (stem.includes(q) || stemNoSpace.includes(qNoSpace)) return 50;
  if (title.includes(q) || titleNoSpace.includes(qNoSpace)) return 40;
  if (rel.includes(q)) return 25;
  return 0;
}

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Turn inert `<span class="wikilink">` chips from `renderNoteHtml` into clickable `/wiki/find` links. */
export function linkifyWikiHtml(html: string, orgId?: string): string {
  const orgParam = orgId ? `&org=${encodeURIComponent(orgId)}` : "";
  return html.replace(/<span class="wikilink">([^<]*)<\/span>/g, (_m, inner: string) => {
    const rawTarget = decodeBasicEntities(inner).split("|")[0]?.trim() ?? "";
    if (!rawTarget) return `<span class="wikilink">${inner}</span>`;
    return `<a class="wikilink" href="/wiki/find?q=${encodeURIComponent(rawTarget)}${orgParam}">${inner}</a>`;
  });
}

/** Parse leading YAML-style `---\nkey: value\n---` frontmatter for Obsidian Properties view. */
export function extractFrontmatter(md: string): { props: FrontmatterProp[]; body: string } {
  const normalized = md.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { props: [], body: normalized };
  const closeIdx = normalized.indexOf("\n---\n", 4);
  const closeEof = closeIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const endIdx = closeIdx !== -1 ? closeIdx : closeEof;
  if (endIdx === -1) return { props: [], body: normalized };

  const block = normalized.slice(4, endIdx);
  const body = closeIdx !== -1 ? normalized.slice(closeIdx + 5) : "";
  const props: FrontmatterProp[] = [];
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) props.push({ key, value });
  }
  return { props, body };
}

function slugifyHeading(text: string, seen: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

/** Extract H1–H4 headings outside fenced code blocks for the Obsidian right-side Outline panel. */
export function extractOutline(md: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  const seen = new Map<string, number>();
  let inFence = false;
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const level = m[1]!.length;
    const text = m[2]!.trim();
    if (!text) continue;
    items.push({ level, text, id: slugifyHeading(text, seen) });
  }
  return items;
}

/** Attach matching `id` attributes onto `<h1>`..`<h4>` tags emitted by `renderNoteHtml`. */
export function injectHeadingIds(html: string, outline: OutlineItem[]): string {
  let idx = 0;
  return html.replace(/<h([1-4])>/g, (match, level: string) => {
    const item = outline[idx];
    if (item && String(item.level) === level) {
      idx += 1;
      return `<h${level} id="${esc(item.id)}">`;
    }
    return match;
  });
}

/** Build sorted folder/file tree (folders first, then files alphabetically). */
export function buildFolderTree(notes: WikiNoteRow[]): FolderNode {
  const root: FolderNode = { kind: "folder", name: "", path: "", children: [] };
  const folderMap = new Map<string, FolderNode>([["", root]]);

  for (const note of notes) {
    const parts = note.rel_path.split("/").filter(Boolean);
    let parent = root;
    let curPath = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let next = folderMap.get(curPath);
      if (!next) {
        next = { kind: "folder", name: seg, path: curPath, children: [] };
        folderMap.set(curPath, next);
        parent.children.push(next);
      }
      parent = next;
    }
    parent.children.push({ kind: "file", name: noteTitle(note), note });
  }

  const sortNode = (folder: FolderNode) => {
    folder.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name, "ko");
    });
    for (const ch of folder.children) {
      if (ch.kind === "folder") sortNode(ch);
    }
  };
  sortNode(root);
  return root;
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function renderTreeHtml(nodes: TreeNode[], activeDocId: string | null, openPaths: Set<string>): string {
  return nodes
    .map((node) => {
      if (node.kind === "folder") {
        const isOpen = openPaths.has(node.path) || !activeDocId;
        return `<details class="tree-folder" data-path="${esc(node.path)}"${isOpen ? " open" : ""}>
          <summary><span class="tree-chev">▸</span><span class="tree-folder-name">${esc(node.name)}</span></summary>
          <div class="tree-children">${renderTreeHtml(node.children, activeDocId, openPaths)}</div>
        </details>`;
      }
      const n = node.note;
      const active = n.doc_id === activeDocId ? " active" : "";
      const href = `/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}`;
      return `<a class="tree-file${active}" data-name="${esc((node.name + " " + n.rel_path).toLowerCase())}" href="${href}" title="${esc(n.rel_path)}">${esc(node.name)}</a>`;
    })
    .join("");
}

function ancestorFolders(relPath: string): Set<string> {
  const parts = relPath.split("/").filter(Boolean);
  const out = new Set<string>();
  let cur = "";
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
    out.add(cur);
  }
  return out;
}

function resolveDocLinks(
  notes: WikiNoteRow[],
  edges: WikiLinkEdge[],
  active: WikiNoteRow | null,
): {
  outgoing: Array<{ label: string; docId: string | null; orgId: string | null }>;
  backlinks: WikiNoteRow[];
  graphNodes: Array<{ id: string; label: string; href: string; center?: boolean; missing?: boolean }>;
  graphEdges: Array<{ source: string; target: string }>;
} {
  const byStem = new Map<string, WikiNoteRow>();
  const byDoc = new Map<string, WikiNoteRow>();
  for (const n of notes) {
    byDoc.set(n.doc_id, n);
    byStem.set(noteStem(n.rel_path).toLowerCase(), n);
    if (n.title?.trim()) byStem.set(n.title.trim().toLowerCase(), n);
  }

  const graphNodes: Array<{ id: string; label: string; href: string; center?: boolean; missing?: boolean }> = [];
  const graphEdges: Array<{ source: string; target: string }> = [];
  const nodeSeen = new Set<string>();
  const outgoing: Array<{ label: string; docId: string | null; orgId: string | null }> = [];
  const backlinks: WikiNoteRow[] = [];

  if (!active) return { outgoing, backlinks, graphNodes, graphEdges };

  const activeStem = noteStem(active.rel_path).toLowerCase();
  const activeTitle = (active.title ?? "").trim().toLowerCase();

  const addNode = (id: string, label: string, href: string, opts?: { center?: boolean; missing?: boolean }) => {
    if (nodeSeen.has(id)) return;
    nodeSeen.add(id);
    graphNodes.push({ id, label, href, ...opts });
  };

  addNode(
    active.doc_id,
    noteTitle(active),
    `/wiki/note/${encodeURIComponent(active.org_id)}/${encodeURIComponent(active.doc_id)}`,
    { center: true },
  );

  const outSeen = new Set<string>();
  const backSeen = new Set<string>();

  for (const e of edges) {
    if (e.from_doc === active.doc_id) {
      const targetKey = e.to_title.trim().toLowerCase();
      if (!targetKey || targetKey === activeStem || targetKey === activeTitle) continue;
      if (outSeen.has(targetKey)) continue;
      outSeen.add(targetKey);
      const hit = byStem.get(targetKey) ?? null;
      if (hit && hit.doc_id !== active.doc_id) {
        outgoing.push({ label: noteTitle(hit), docId: hit.doc_id, orgId: hit.org_id });
        addNode(hit.doc_id, noteTitle(hit), `/wiki/note/${encodeURIComponent(hit.org_id)}/${encodeURIComponent(hit.doc_id)}`);
        graphEdges.push({ source: active.doc_id, target: hit.doc_id });
      } else {
        const missingId = `missing:${targetKey}`;
        outgoing.push({ label: e.to_title, docId: null, orgId: active.org_id });
        addNode(missingId, e.to_title, `/wiki/find?q=${encodeURIComponent(e.to_title)}&org=${encodeURIComponent(active.org_id)}`, { missing: true });
        graphEdges.push({ source: active.doc_id, target: missingId });
      }
    } else {
      const targetKey = e.to_title.trim().toLowerCase();
      if (targetKey === activeStem || (activeTitle && targetKey === activeTitle)) {
        const src = byDoc.get(e.from_doc);
        if (src && src.doc_id !== active.doc_id && !backSeen.has(src.doc_id)) {
          backSeen.add(src.doc_id);
          backlinks.push(src);
          addNode(src.doc_id, noteTitle(src), `/wiki/note/${encodeURIComponent(src.org_id)}/${encodeURIComponent(src.doc_id)}`);
          graphEdges.push({ source: src.doc_id, target: active.doc_id });
        }
      }
    }
  }

  return { outgoing, backlinks, graphNodes, graphEdges };
}

const MAX_VAULT_GRAPH_NODES = 80;

export function buildVaultGraphData(notes: WikiNoteRow[], edges: WikiLinkEdge[], activeDocId?: string | null) {
  const byStem = new Map<string, WikiNoteRow>();
  const byDoc = new Map<string, WikiNoteRow>();
  for (const n of notes) {
    byDoc.set(n.doc_id, n);
    byStem.set(noteStem(n.rel_path).toLowerCase(), n);
    if (n.title?.trim()) byStem.set(n.title.trim().toLowerCase(), n);
  }
  const seen = new Set<string>();
  const allLinks: Array<{ source: string; target: string }> = [];
  const degree = new Map<string, number>();
  for (const e of edges) {
    if (!byDoc.has(e.from_doc)) continue;
    const target = byStem.get(e.to_title.trim().toLowerCase());
    if (!target || target.doc_id === e.from_doc) continue;
    const key = `${e.from_doc}->${target.doc_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    allLinks.push({ source: e.from_doc, target: target.doc_id });
    degree.set(e.from_doc, (degree.get(e.from_doc) ?? 0) + 1);
    degree.set(target.doc_id, (degree.get(target.doc_id) ?? 0) + 1);
  }

  let picked = notes;
  if (notes.length > MAX_VAULT_GRAPH_NODES) {
    picked = [...notes]
      .sort((a, b) => {
        if (a.doc_id === activeDocId) return -1;
        if (b.doc_id === activeDocId) return 1;
        return (degree.get(b.doc_id) ?? 0) - (degree.get(a.doc_id) ?? 0) || a.rel_path.localeCompare(b.rel_path);
      })
      .slice(0, MAX_VAULT_GRAPH_NODES);
  }
  const pickedIds = new Set(picked.map((n) => n.doc_id));
  const nodes = picked.map((n) => ({
    id: n.doc_id,
    label: noteTitle(n),
    href: `/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}`,
    folder: n.rel_path.includes("/") ? n.rel_path.split("/")[0]! : "",
    center: n.doc_id === activeDocId,
  }));
  const links = allLinks.filter((l) => pickedIds.has(l.source) && pickedIds.has(l.target));
  return { nodes, links, totalNodes: notes.length, totalLinks: allLinks.length };
}

const OBSIDIAN_CSS = `
  :root {
    color-scheme: dark;
    --bg-ribbon: #181818;
    --bg-side: #202022;
    --bg-main: #1e1e1e;
    --bg-tabbar: #1a1a1c;
    --bg-hover: rgba(255, 255, 255, 0.06);
    --bg-active: rgba(168, 130, 255, 0.16);
    --bg-input: #161618;
    --border: #2f2f34;
    --text: #dcddde;
    --text-soft: #b3b3b8;
    --text-muted: #7f8087;
    --accent: #a882ff;
    --accent-soft: rgba(168, 130, 255, 0.14);
    --accent-line: rgba(168, 130, 255, 0.42);
    --node-missing: #5a5a63;
    --font-ui: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif;
    --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace;
  }
  html[data-theme="light"] {
    color-scheme: light;
    --bg-ribbon: #efefee;
    --bg-side: #f6f6f4;
    --bg-main: #ffffff;
    --bg-tabbar: #f3f3f1;
    --bg-hover: rgba(0, 0, 0, 0.045);
    --bg-active: rgba(124, 92, 255, 0.12);
    --bg-input: #ffffff;
    --border: #e4e4e0;
    --text: #1f1f22;
    --text-soft: #434348;
    --text-muted: #73737a;
    --accent: #7c5cff;
    --accent-soft: rgba(124, 92, 255, 0.1);
    --accent-line: rgba(124, 92, 255, 0.35);
    --node-missing: #b8b8c0;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; overflow: hidden; background: var(--bg-main); color: var(--text); font-family: var(--font-ui); -webkit-font-smoothing: antialiased; }
  button, input, textarea { font-family: inherit; }
  a { color: inherit; }

  .app { display: flex; width: 100vw; height: 100vh; overflow: hidden; }

  /* Far-left Obsidian Ribbon */
  .ribbon { width: 42px; flex: none; background: var(--bg-ribbon); border-right: 1px solid var(--border);
            display: flex; flex-direction: column; align-items: center; padding: 8px 0; gap: 4px; }
  .rib-btn { width: 30px; height: 30px; border: 0; border-radius: 6px; background: transparent; color: var(--text-muted);
             display: grid; place-items: center; cursor: pointer; text-decoration: none; font-size: 15px; }
  .rib-btn:hover { background: var(--bg-hover); color: var(--text); }
  .rib-btn.active { color: var(--accent); background: var(--accent-soft); }
  .rib-spacer { flex: 1; }

  /* Left Sidebar: File Explorer */
  .side-left { width: 256px; flex: none; background: var(--bg-side); border-right: 1px solid var(--border);
               display: flex; flex-direction: column; min-width: 0; }
  .app.hide-left .side-left { display: none; }
  .side-head { height: 40px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px;
               border-bottom: 1px solid var(--border); flex: none; }
  .vault-title { font-size: 12.5px; font-weight: 700; letter-spacing: 0.02em; color: var(--text); display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vault-select { flex: 1; min-width: 0; margin-right: 6px; height: 26px; border-radius: 5px; border: 1px solid var(--border); background: var(--bg-input); color: var(--text); font-size: 12px; font-weight: 600; padding: 0 6px; outline: none; cursor: pointer; }
  .vault-select:focus { border-color: var(--accent); }
  .vault-count { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); }
  .tree-filter-wrap { padding: 8px 10px 6px; flex: none; }
  .tree-filter { width: 100%; height: 28px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-input);
                 color: var(--text); font-size: 12.5px; padding: 0 9px; outline: none; }
  .tree-filter:focus { border-color: var(--accent); }
  .tree-scroll { flex: 1; overflow-y: auto; padding: 4px 6px 16px; }
  .tree-folder > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 5px;
                           padding: 4px 6px; border-radius: 5px; font-size: 13px; font-weight: 500; color: var(--text-soft); user-select: none; }
  .tree-folder > summary::-webkit-details-marker { display: none; }
  .tree-folder > summary:hover { background: var(--bg-hover); color: var(--text); }
  .tree-chev { display: inline-block; width: 12px; font-size: 10px; color: var(--text-muted); transition: transform 0.12s; }
  .tree-folder[open] > summary > .tree-chev { transform: rotate(90deg); }
  .tree-children { padding-left: 12px; margin-left: 6px; border-left: 1px solid var(--border); }
  .tree-file { display: block; padding: 4px 8px; border-radius: 5px; font-size: 13px; color: var(--text-soft);
               text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tree-file:hover { background: var(--bg-hover); color: var(--text); }
  .tree-file.active { background: var(--bg-active); color: var(--accent); font-weight: 600; }
  .tree-file.hidden { display: none; }
  .side-foot { border-top: 1px solid var(--border); padding: 8px 10px; display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-muted); flex: none; }
  .side-foot-email { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link-btn { border: 0; background: transparent; color: var(--text-muted); font-size: 11.5px; cursor: pointer; padding: 2px 5px; border-radius: 4px; }
  .link-btn:hover { background: var(--bg-hover); color: var(--text); }

  /* Center Pane */
  .main-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--bg-main); }
  .tabbar { height: 40px; background: var(--bg-tabbar); border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 8px; padding: 0 12px; flex: none; }
  .tab-chip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px; border-radius: 6px;
              background: var(--bg-main); border: 1px solid var(--border); font-size: 12.5px; font-weight: 600; color: var(--text); max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .breadcrumb { font-size: 11.5px; font-family: var(--font-mono); color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
  .tab-actions { display: flex; align-items: center; gap: 5px; flex: none; }
  .btn { height: 28px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-side);
         color: var(--text-soft); font-size: 12px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; text-decoration: none; white-space: nowrap; }
  .btn:hover { background: var(--bg-hover); color: var(--text); }
  .btn-accent { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }
  .btn-accent:hover { background: var(--accent-line); color: #fff; }
  .save-status { font-size: 11.5px; color: var(--text-muted); font-family: var(--font-mono); }

  .doc-scroll { flex: 1; overflow-y: auto; }
  .doc-inner { max-width: 780px; margin: 0 auto; padding: 36px 44px 80px; }
  h1.doc-title { font-size: 2rem; font-weight: 700; letter-spacing: -0.025em; line-height: 1.2; margin: 0 0 18px; color: var(--text); word-break: keep-all; }

  /* Obsidian Properties block */
  .props-box { border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; margin-bottom: 22px; background: var(--bg-side); }
  .props-head { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-muted); margin-bottom: 6px; }
  .props-grid { display: grid; grid-template-columns: 120px 1fr; gap: 4px 10px; font-size: 12.5px; }
  .prop-k { color: var(--text-muted); font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; }
  .prop-v { color: var(--text-soft); word-break: break-word; }

  /* Markdown body */
  article { font-size: 15.5px; line-height: 1.72; color: var(--text-soft); word-break: keep-all; }
  article > :first-child { margin-top: 0; }
  article h1, article h2, article h3, article h4 { color: var(--text); font-weight: 650; line-height: 1.3; margin: 1.5em 0 0.5em; scroll-margin-top: 18px; }
  article h1 { font-size: 1.5rem; } article h2 { font-size: 1.28rem; border-bottom: 1px solid var(--border); padding-bottom: 5px; }
  article h3 { font-size: 1.1rem; } article h4 { font-size: 1rem; }
  article strong { color: var(--text); font-weight: 650; }
  article p, article ul, article ol { margin: 0 0 0.95em; }
  article ul, article ol { padding-left: 1.45em; }
  article li { margin: 0.28em 0; }
  article hr { border: 0; border-top: 1px solid var(--border); margin: 1.8em 0; }
  article a { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--accent-line); }
  a.wikilink, .wikilink { color: var(--accent); background: var(--accent-soft); padding: 0.05em 0.4em; border-radius: 4px;
                          text-decoration: none; font-weight: 500; }
  a.wikilink:hover { background: var(--accent-line); color: #fff; }
  article pre { background: var(--bg-input); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; overflow-x: auto; font-size: 13px; line-height: 1.55; }
  article code { background: var(--bg-hover); padding: 0.12em 0.36em; border-radius: 4px; font-size: 0.86em; font-family: var(--font-mono); color: var(--text); }
  article pre code { background: none; padding: 0; }
  article blockquote { margin: 0 0 1em; padding: 8px 14px; border-left: 3px solid var(--accent); background: var(--accent-soft); border-radius: 0 6px 6px 0; color: var(--text-soft); }
  .md-table { margin: 14px 0 1em; overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
  .md-table table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
  .md-table th, .md-table td { border-bottom: 1px solid var(--border); padding: 7px 11px; text-align: left; }
  .md-table th { background: var(--bg-side); color: var(--text); font-weight: 600; }

  /* Edit Mode */
  .editor-wrap { flex: 1; display: none; flex-direction: column; min-height: 0; }
  .main-pane.editing .doc-scroll { display: none; }
  .main-pane.editing .editor-wrap { display: flex; }
  .editor-area { flex: 1; width: 100%; border: 0; resize: none; outline: none; background: var(--bg-main); color: var(--text);
                 font-family: var(--font-mono); font-size: 14px; line-height: 1.65; padding: 28px 44px; max-width: 900px; margin: 0 auto; }

  /* Right Sidebar: Local Graph, Backlinks, Outline */
  .side-right { width: 276px; flex: none; background: var(--bg-side); border-left: 1px solid var(--border);
                display: flex; flex-direction: column; overflow-y: auto; }
  .app.hide-right .side-right { display: none; }
  .panel { border-bottom: 1px solid var(--border); padding: 12px; }
  .panel-head { display: flex; align-items: center; justify-content: space-between; font-size: 11px; font-weight: 700;
                text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-muted); margin-bottom: 8px; }
  .panel-count { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
  .graph-box { background: var(--bg-input); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; height: 210px; position: relative; }
  .graph-box svg { width: 100%; height: 100%; display: block; }
  .g-link { stroke: var(--border); stroke-width: 1.4; }
  .g-node { cursor: pointer; }
  .g-node text { font-size: 10.5px; fill: var(--text-soft); pointer-events: none; font-family: var(--font-ui); }
  .g-node:hover text { fill: var(--text); font-weight: 600; }
  .backlink-list, .outline-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
  .backlink-list a, .outline-list a { display: block; padding: 4px 7px; border-radius: 5px; font-size: 12.5px; color: var(--text-soft);
                                      text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .backlink-list a:hover, .outline-list a:hover { background: var(--bg-hover); color: var(--text); }
  .outline-list .lv-2 { padding-left: 16px; }
  .outline-list .lv-3 { padding-left: 26px; font-size: 12px; }
  .outline-list .lv-4 { padding-left: 34px; font-size: 11.5px; }
  .panel-empty { font-size: 12px; color: var(--text-muted); margin: 0; }

  /* Search / Empty State */
  .state-list { list-style: none; margin: 16px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .state-list a { display: flex; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--border);
                  border-radius: 8px; text-decoration: none; background: var(--bg-side); }
  .state-list a:hover { border-color: var(--accent-line); background: var(--bg-hover); }
  .state-path { font-family: var(--font-mono); font-size: 12px; color: var(--text-muted); }

  /* Overlays: Quick Switcher & Vault Graph */
  .overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.56); display: none; align-items: flex-start; justify-content: center; padding-top: 10vh; z-index: 40; }
  .overlay.open { display: flex; }
  .switcher { width: min(560px, 92vw); background: var(--bg-side); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45); }
  .switcher input { width: 100%; height: 48px; border: 0; border-bottom: 1px solid var(--border); background: var(--bg-input); color: var(--text); font-size: 15px; padding: 0 16px; outline: none; }
  .switcher-list { max-height: 340px; overflow-y: auto; padding: 6px; }
  .switcher-item { display: flex; justify-content: space-between; gap: 12px; padding: 9px 12px; border-radius: 7px; text-decoration: none; color: var(--text); font-size: 13.5px; }
  .switcher-item:hover, .switcher-item.sel { background: var(--accent-soft); color: var(--accent); }
  .switcher-path { font-family: var(--font-mono); font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 50%; }

  .graph-modal { width: min(920px, 94vw); height: min(640px, 84vh); background: var(--bg-side); border: 1px solid var(--border); border-radius: 12px; display: flex; flex-direction: column; overflow: hidden; }
  .graph-modal-head { height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 0 14px; border-bottom: 1px solid var(--border); font-size: 13px; font-weight: 600; }
  .graph-modal svg { flex: 1; width: 100%; height: 100%; background: var(--bg-input); }

  @media (max-width: 960px) {
    .side-right { display: none; }
    .doc-inner { padding: 24px 20px 60px; }
  }
  @media (max-width: 700px) {
    .side-left { position: fixed; left: 42px; top: 0; bottom: 0; z-index: 30; box-shadow: 12px 0 32px rgba(0, 0, 0, 0.4); }
    .app:not(.mobile-left-open) .side-left { display: none; }
  }
`;

export interface VaultSummary {
  orgId: string;
  orgSlug?: string;
  vaultName: string;
  count: number;
}

export interface ObsidianShellInput {
  pageTitle: string;
  vaultName: string;
  currentOrgId?: string;
  vaults?: VaultSummary[];
  userEmail: string;
  notes: WikiNoteRow[];
  activeNote: WikiNoteRow | null;
  edges: WikiLinkEdge[];
  openHref: string;
  mainHtml: string;
  canEdit?: boolean;
  rawMarkdown?: string;
}

export function renderObsidianShell(opts: ObsidianShellInput): string {
  const tree = buildFolderTree(opts.notes);
  const openPaths = opts.activeNote ? ancestorFolders(opts.activeNote.rel_path) : new Set<string>();
  const treeHtml = renderTreeHtml(tree.children, opts.activeNote?.doc_id ?? null, openPaths);
  const links = resolveDocLinks(opts.notes, opts.edges, opts.activeNote);
  const vaultGraph = buildVaultGraphData(opts.notes, opts.edges, opts.activeNote?.doc_id ?? null);
  const vaultSwitcher =
    opts.vaults && opts.vaults.length > 1
      ? `<select class="vault-select" id="vault-select" aria-label="볼트 선택">${opts.vaults
          .map(
            (v) =>
              `<option value="${esc(v.orgId)}"${v.orgId === (opts.currentOrgId ?? opts.activeNote?.org_id) ? " selected" : ""}>${esc(v.vaultName)} (${v.count})</option>`,
          )
          .join("")}</select>`
      : `<div class="vault-title"><span>◈</span><span>${esc(opts.vaultName)}</span></div>`;

  const outlineItems = opts.rawMarkdown ? extractOutline(extractFrontmatter(opts.rawMarkdown).body) : [];
  const outlineHtml = outlineItems.length
    ? `<ul class="outline-list">${outlineItems.map((h) => `<li class="lv-${h.level}"><a href="#${esc(h.id)}">${esc(h.text)}</a></li>`).join("")}</ul>`
    : `<p class="panel-empty">제목(Heading)이 없습니다.</p>`;

  const backlinksHtml = links.backlinks.length
    ? `<ul class="backlink-list">${links.backlinks
        .map((n) => `<li><a href="/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}" title="${esc(n.rel_path)}">${esc(noteTitle(n))}</a></li>`)
        .join("")}</ul>`
    : `<p class="panel-empty">이 문서를 가리키는 노트가 없습니다.</p>`;

  const switcherItems = opts.notes.map((n) => ({
    title: noteTitle(n),
    path: n.rel_path,
    href: `/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}`,
  }));

  const tabTitle = opts.activeNote ? noteTitle(opts.activeNote) : opts.pageTitle;
  const crumb = opts.activeNote ? `${opts.vaultName} / ${opts.activeNote.rel_path}` : opts.vaultName;
  const editBtn = opts.canEdit && opts.activeNote
    ? `<button type="button" class="btn btn-accent" id="btn-edit-toggle" title="편집 전환 (Ctrl+E)">편집</button>
       <button type="button" class="btn" id="btn-save-note" style="display:none" title="저장 (Ctrl+S)">저장</button>`
    : "";

  const saveEndpoint = opts.activeNote
    ? `/wiki/api/note/${encodeURIComponent(opts.activeNote.org_id)}/${encodeURIComponent(opts.activeNote.doc_id)}`
    : "";

  return `<!doctype html>
<html lang="ko" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${esc(opts.pageTitle)} · ${esc(BRAND_NAME)}</title>
<script>try{const t=localStorage.getItem('accord-wiki-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t);}catch{}</script>
<style>${FONT_FACE_CSS}
${OBSIDIAN_CSS}</style>
</head>
<body>
<div class="app" id="app">
  <nav class="ribbon" aria-label="도구">
    <button type="button" class="rib-btn" id="rib-search" title="빠른 이동 (Ctrl+K)" aria-label="빠른 이동">⌕</button>
    <button type="button" class="rib-btn active" id="rib-left" title="파일 탐색기 토글" aria-label="파일 탐색기">◧</button>
    <button type="button" class="rib-btn" id="rib-graph" title="전체 그래프 보기" aria-label="전체 그래프">◎</button>
    <div class="rib-spacer"></div>
    <button type="button" class="rib-btn" id="rib-theme" title="다크/라이트 전환" aria-label="테마 전환">◐</button>
    <a class="rib-btn" href="${esc(opts.openHref)}" title="데스크톱 앱에서 열기" aria-label="데스크톱 앱에서 열기">↗</a>
  </nav>

  <aside class="side-left" aria-label="파일 탐색기">
    <div class="side-head">
      ${vaultSwitcher}
      <span class="vault-count">${opts.notes.length}</span>
    </div>
    <div class="tree-filter-wrap">
      <input type="search" class="tree-filter" id="tree-filter" placeholder="노트 필터…" aria-label="노트 필터" />
    </div>
    <div class="tree-scroll" id="tree-scroll">${treeHtml || '<p class="panel-empty" style="padding:8px">문서가 없습니다.</p>'}</div>
    <div class="side-foot">
      <span class="side-foot-email" title="${esc(opts.userEmail)}">${esc(opts.userEmail)}</span>
      <button type="button" class="link-btn" id="btn-logout">로그아웃</button>
    </div>
  </aside>

  <section class="main-pane" id="main-pane">
    <header class="tabbar">
      <div class="tab-chip">${esc(tabTitle)}</div>
      <div class="breadcrumb" title="${esc(crumb)}">${esc(crumb)}</div>
      <span class="save-status" id="save-status"></span>
      <div class="tab-actions">
        <button type="button" class="btn" id="btn-quick" title="Ctrl+K">검색 Ctrl+K</button>
        ${editBtn}
        <a class="btn" href="${esc(opts.openHref)}">앱에서 열기</a>
        <button type="button" class="btn" id="rib-right" title="우측 패널 토글" aria-label="우측 패널">◨</button>
      </div>
    </header>

    <div class="doc-scroll" id="doc-scroll">
      <div class="doc-inner" id="doc-inner">${opts.mainHtml}</div>
    </div>

    ${opts.canEdit && opts.activeNote ? `<div class="editor-wrap">
      <textarea class="editor-area" id="editor-area" spellcheck="false" aria-label="마크다운 편집기">${esc(opts.rawMarkdown ?? "")}</textarea>
    </div>` : ""}
  </section>

  <aside class="side-right" aria-label="문맥 패널">
    <div class="panel">
      <div class="panel-head"><span>로컬 그래프</span><span class="panel-count">${links.graphNodes.length}</span></div>
      <div class="graph-box"><svg id="local-graph" viewBox="0 0 250 210"></svg></div>
    </div>
    <div class="panel">
      <div class="panel-head"><span>백링크</span><span class="panel-count">${links.backlinks.length}</span></div>
      ${backlinksHtml}
    </div>
    <div class="panel">
      <div class="panel-head"><span>목차</span><span class="panel-count">${outlineItems.length}</span></div>
      <div id="outline-container">${outlineHtml}</div>
    </div>
  </aside>
</div>

<div class="overlay" id="switcher-overlay" role="dialog" aria-modal="true" aria-label="빠른 이동">
  <div class="switcher">
    <input type="search" id="switcher-input" placeholder="문서 이름 또는 경로 입력… (Enter 이동)" autocomplete="off" />
    <div class="switcher-list" id="switcher-list"></div>
  </div>
</div>

<div class="overlay" id="graph-overlay" role="dialog" aria-modal="true" aria-label="전체 그래프">
  <div class="graph-modal">
    <div class="graph-modal-head">
      <span>전체 볼트 그래프 · ${esc(opts.vaultName)} (${vaultGraph.nodes.length < vaultGraph.totalNodes ? `상위 ${vaultGraph.nodes.length}/${vaultGraph.totalNodes}개 노트` : `${vaultGraph.totalNodes}개 노트`}, ${vaultGraph.links.length}개 연결)</span>
      <button type="button" class="btn" id="btn-close-graph">닫기 (Esc)</button>
    </div>
    <svg id="vault-graph" viewBox="0 0 900 580"></svg>
  </div>
</div>

<script>
(() => {
  const app = document.getElementById('app');
  const mainPane = document.getElementById('main-pane');
  const SWITCHER_ITEMS = ${safeJsonForScript(switcherItems)};
  const LOCAL_GRAPH = ${safeJsonForScript({ nodes: links.graphNodes, edges: links.graphEdges })};
  const VAULT_GRAPH = ${safeJsonForScript(vaultGraph)};
  const SAVE_URL = ${safeJsonForScript(saveEndpoint)};
  const ORG_ID = ${safeJsonForScript(opts.activeNote?.org_id ?? "")};

  // Theme toggle
  document.getElementById('rib-theme').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('accord-wiki-theme', next); } catch {}
  });

  // Panel toggles
  document.getElementById('rib-left').addEventListener('click', (e) => {
    if (window.innerWidth <= 700) {
      app.classList.toggle('mobile-left-open');
    } else {
      const hidden = app.classList.toggle('hide-left');
      e.currentTarget.classList.toggle('active', !hidden);
    }
  });
  document.getElementById('rib-right').addEventListener('click', () => {
    app.classList.toggle('hide-right');
  });

  // File tree filter
  const filterEl = document.getElementById('tree-filter');
  filterEl.addEventListener('input', () => {
    const q = filterEl.value.trim().toLowerCase();
    document.querySelectorAll('.tree-file').forEach((el) => {
      const hit = !q || (el.getAttribute('data-name') || '').includes(q);
      el.classList.toggle('hidden', !hit);
    });
    if (q) {
      document.querySelectorAll('.tree-folder').forEach((d) => { d.open = true; });
    }
  });

  // Logout
  document.getElementById('btn-logout').addEventListener('click', async () => {
    try { await fetch('/api/auth/sign-out', { method: 'POST' }); } catch {}
    location.href = '/wiki/login';
  });
  const vaultSel = document.getElementById('vault-select');
  if (vaultSel) {
    vaultSel.addEventListener('change', () => {
      location.href = '/wiki?org=' + encodeURIComponent(vaultSel.value);
    });
  }

  // SVG graph renderer
  function renderRadialGraph(svg, nodes, edges, w, h, centerId) {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!nodes.length) return;
    const ns = 'http://www.w3.org/2000/svg';
    const pos = new Map();
    const cx = w / 2, cy = h / 2;
    const others = nodes.filter((n) => n.id !== centerId);
    const center = nodes.find((n) => n.id === centerId);
    if (center) pos.set(center.id, { x: cx, y: cy });
    const r = Math.max(40, Math.min(w, h) * 0.36);
    others.forEach((n, i) => {
      const a = (Math.PI * 2 * i) / Math.max(1, others.length) - Math.PI / 2;
      pos.set(n.id, { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    });

    for (const e of edges) {
      const a = pos.get(e.source), b = pos.get(e.target);
      if (!a || !b) continue;
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', a.x); line.setAttribute('y1', a.y);
      line.setAttribute('x2', b.x); line.setAttribute('y2', b.y);
      line.setAttribute('class', 'g-link');
      svg.appendChild(line);
    }

    for (const n of nodes) {
      const p = pos.get(n.id);
      if (!p) continue;
      const g = document.createElementNS(ns, 'g');
      g.setAttribute('class', 'g-node');
      g.addEventListener('click', () => { location.href = n.href; });
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', p.x); c.setAttribute('cy', p.y);
      c.setAttribute('r', n.center ? 7 : 5);
      c.setAttribute('fill', n.center ? 'var(--accent)' : n.missing ? 'var(--node-missing)' : 'var(--text-soft)');
      const t = document.createElementNS(ns, 'text');
      t.setAttribute('x', p.x); t.setAttribute('y', p.y + (n.center ? 19 : 15));
      t.setAttribute('text-anchor', 'middle');
      const short = n.label.length > 18 ? n.label.slice(0, 17) + '…' : n.label;
      t.textContent = short;
      g.appendChild(c); g.appendChild(t);
      svg.appendChild(g);
    }
  }

  renderRadialGraph(document.getElementById('local-graph'), LOCAL_GRAPH.nodes, LOCAL_GRAPH.edges, 250, 210, ${safeJsonForScript(opts.activeNote?.doc_id ?? "")});

  // Vault Graph modal
  const graphOverlay = document.getElementById('graph-overlay');
  let vaultRendered = false;
  document.getElementById('rib-graph').addEventListener('click', () => {
    graphOverlay.classList.add('open');
    if (!vaultRendered) {
      vaultRendered = true;
      renderRadialGraph(document.getElementById('vault-graph'), VAULT_GRAPH.nodes, VAULT_GRAPH.links, 900, 580, VAULT_GRAPH.nodes[0]?.id || '');
    }
  });
  document.getElementById('btn-close-graph').addEventListener('click', () => graphOverlay.classList.remove('open'));
  graphOverlay.addEventListener('click', (e) => { if (e.target === graphOverlay) graphOverlay.classList.remove('open'); });

  // Quick Switcher (Ctrl+K)
  const swOverlay = document.getElementById('switcher-overlay');
  const swInput = document.getElementById('switcher-input');
  const swList = document.getElementById('switcher-list');
  let swSel = 0;
  let swFiltered = SWITCHER_ITEMS.slice(0, 25);

  function renderSwitcher() {
    swList.innerHTML = '';
    swFiltered.forEach((item, idx) => {
      const a = document.createElement('a');
      a.className = 'switcher-item' + (idx === swSel ? ' sel' : '');
      a.href = item.href;
      const t = document.createElement('span'); t.textContent = item.title;
      const p = document.createElement('span'); p.className = 'switcher-path'; p.textContent = item.path;
      a.appendChild(t); a.appendChild(p);
      swList.appendChild(a);
    });
  }
  function openSwitcher() {
    swOverlay.classList.add('open');
    swInput.value = '';
    swFiltered = SWITCHER_ITEMS.slice(0, 25);
    swSel = 0;
    renderSwitcher();
    swInput.focus();
  }
  document.getElementById('rib-search').addEventListener('click', openSwitcher);
  document.getElementById('btn-quick').addEventListener('click', openSwitcher);
  swOverlay.addEventListener('click', (e) => { if (e.target === swOverlay) swOverlay.classList.remove('open'); });
  swInput.addEventListener('input', () => {
    const q = swInput.value.trim().toLowerCase();
    swFiltered = SWITCHER_ITEMS.filter((x) => !q || x.title.toLowerCase().includes(q) || x.path.toLowerCase().includes(q)).slice(0, 25);
    swSel = 0;
    renderSwitcher();
  });
  swInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); swSel = Math.min(swFiltered.length - 1, swSel + 1); renderSwitcher(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); swSel = Math.max(0, swSel - 1); renderSwitcher(); }
    if (e.key === 'Enter' && swFiltered[swSel]) { e.preventDefault(); location.href = swFiltered[swSel].href; }
  });

  // Editor toggle & save (Ctrl+E / Ctrl+S)
  const btnToggle = document.getElementById('btn-edit-toggle');
  const btnSave = document.getElementById('btn-save-note');
  const editor = document.getElementById('editor-area');
  const statusEl = document.getElementById('save-status');

  function setEditing(on) {
    if (!btnToggle || !editor || !btnSave) return;
    mainPane.classList.toggle('editing', on);
    btnToggle.textContent = on ? '읽기' : '편집';
    btnSave.style.display = on ? 'inline-flex' : 'none';
    if (on) editor.focus();
  }

  async function saveNote() {
    if (!SAVE_URL || !editor) return;
    statusEl.textContent = '저장 중…';
    try {
      const res = await fetch(SAVE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: editor.value }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || '저장하지 못했어요');
      document.getElementById('doc-inner').innerHTML = j.mainHtml;
      document.getElementById('outline-container').innerHTML = j.outlineHtml;
      statusEl.textContent = '저장됨';
      setTimeout(() => { if (statusEl.textContent === '저장됨') statusEl.textContent = ''; }, 2000);
    } catch (err) {
      statusEl.textContent = err.message || '오류';
    }
  }

  if (btnToggle) btnToggle.addEventListener('click', () => setEditing(!mainPane.classList.contains('editing')));
  if (btnSave) btnSave.addEventListener('click', () => void saveNote());

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSwitcher(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e' && btnToggle) { e.preventDefault(); setEditing(!mainPane.classList.contains('editing')); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && mainPane.classList.contains('editing')) { e.preventDefault(); void saveNote(); }
    if (e.key === 'Escape') { swOverlay.classList.remove('open'); graphOverlay.classList.remove('open'); }
  });
})();
</script>
</body>
</html>`;
}

function renderPropsHtml(props: FrontmatterProp[]): string {
  if (!props.length) return "";
  const rows = props.map((p) => `<div class="prop-k">${esc(p.key)}</div><div class="prop-v">${esc(p.value)}</div>`).join("");
  return `<div class="props-box"><div class="props-head">속성</div><div class="props-grid">${rows}</div></div>`;
}

function renderNoteBody(note: WikiNoteRow, md: string): { mainHtml: string; outlineHtml: string } {
  const { props, body } = extractFrontmatter(md);
  const outline = extractOutline(body);
  const rendered = renderNoteHtml(body, { notePath: note.rel_path, assetUrl: () => null });
  const linked = linkifyWikiHtml(rendered.bodyHtml, note.org_id);
  const html = injectHeadingIds(linked, outline);
  const mainHtml = `${renderPropsHtml(props)}<h1 class="doc-title">${esc(noteTitle(note))}</h1><article>${html || '<p class="panel-empty">아직 본문이 비어 있습니다.</p>'}</article>`;
  const outlineHtml = outline.length
    ? `<ul class="outline-list">${outline.map((h) => `<li class="lv-${h.level}"><a href="#${esc(h.id)}">${esc(h.text)}</a></li>`).join("")}</ul>`
    : `<p class="panel-empty">제목(Heading)이 없습니다.</p>`;
  return { mainHtml, outlineHtml };
}

function loginPageHtml(next: string): string {
  const google = googleEnabled
    ? `<button type="button" data-provider="google" class="btn ghost">Google로 계속하기</button>`
    : "";
  const microsoft = microsoftEnabled
    ? `<button type="button" data-provider="microsoft" class="btn ghost">Microsoft로 계속하기</button>`
    : "";
  const social = google || microsoft ? `<div class="divider">또는</div>${google}${microsoft}` : "";

  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>로그인 · ${esc(BRAND_NAME)}</title>
<style>${FONT_FACE_CSS}
  :root { --bg: #18181b; --card: #222226; --border: #333339; --text: #f0f0f2; --muted: #9a9aa4; --accent: #a882ff; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; background: var(--bg); color: var(--text);
         font-family: "Inter", -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif; }
  .card { width: min(400px, 100%); background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 34px 30px; }
  .brand { font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); margin-bottom: 10px; display: flex; align-items: center; gap: 6px; }
  h1 { font-size: 22px; margin: 0 0 8px; letter-spacing: -0.02em; word-break: keep-all; }
  .sub { font-size: 13.5px; color: var(--muted); margin: 0 0 22px; line-height: 1.55; word-break: keep-all; }
  label { display: block; font-size: 12.5px; color: var(--muted); margin: 12px 0 5px; }
  input { width: 100%; height: 40px; border-radius: 8px; border: 1px solid var(--border); background: #161619; color: var(--text); padding: 0 12px; font-size: 14px; outline: none; }
  input:focus { border-color: var(--accent); }
  button.primary, button.ghost { width: 100%; height: 40px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; margin-top: 16px; }
  button.primary { background: var(--accent); color: #121215; border: 0; }
  button.primary:hover { filter: brightness(1.08); }
  button.ghost { background: transparent; color: var(--text); border: 1px solid var(--border); margin-top: 8px; }
  .divider { text-align: center; color: var(--muted); font-size: 12px; margin: 14px 0 6px; }
  .err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.4); color: #fca5a5; padding: 9px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 10px; word-break: keep-all; }
  .foot { text-align: center; font-size: 12.5px; color: var(--muted); margin: 18px 0 0; }
  .foot a { color: var(--muted); text-decoration: none; }
  .foot a:hover { color: var(--text); }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">◈ ${esc(BRAND_NAME)}</div>
    <h1>웹 위키 로그인</h1>
    <p class="sub">Accord에서 연결된 위키 문서를 옵시디언 스타일 웹 화면에서 바로 열람하고 편집합니다.</p>
    <div id="err" class="err" style="display:none"></div>
    <form id="f" autocomplete="on">
      <label for="email">이메일</label>
      <input id="email" type="email" required autocomplete="username" autofocus />
      <label for="password">비밀번호</label>
      <input id="password" type="password" required autocomplete="current-password" />
      <button type="submit" class="primary">로그인</button>
    </form>
    ${social}
    <p class="foot"><a href="/">← 서버 홈으로</a></p>
  </div>
  <script>
    const NEXT = ${safeJsonForScript(next)};
    const errEl = document.getElementById('err');
    function showErr(m){ errEl.textContent = m; errEl.style.display = 'block'; }
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      errEl.style.display = 'none';
      const btn = e.target.querySelector('button');
      btn.disabled = true; btn.textContent = '로그인 중…';
      try {
        const res = await fetch('/api/auth/sign-in/email', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: document.getElementById('email').value.trim(),
            password: document.getElementById('password').value,
          }),
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          throw new Error(j.message || '이메일 또는 비밀번호를 확인해 주세요.');
        }
        location.href = NEXT;
      } catch (err) {
        showErr(err.message || '로그인하지 못했어요.');
        btn.disabled = false; btn.textContent = '로그인';
      }
    });
    document.querySelectorAll('button[data-provider]').forEach((b) => {
      b.addEventListener('click', async () => {
        const provider = b.getAttribute('data-provider');
        b.disabled = true;
        try {
          const res = await fetch('/api/auth/sign-in/social', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider, callbackURL: NEXT, errorCallbackURL: '/wiki/login?next=' + encodeURIComponent(NEXT) }),
          });
          const j = await res.json().catch(() => ({}));
          if (j.url) { location.href = j.url; return; }
          throw new Error(j.message || '소셜 로그인을 시작하지 못했어요.');
        } catch (err) {
          showErr(err.message || '소셜 로그인을 시작하지 못했어요.');
          b.disabled = false;
        }
      });
    });
  </script>
</body>
</html>`;
}

function redirectToLogin(c: Context, nextPath: string) {
  return c.redirect(`/wiki/login?next=${encodeURIComponent(safeNextPath(nextPath))}`, 302);
}

async function listReadableNotes(userId: string, orgFilter?: string): Promise<WikiNoteRow[]> {
  const params: unknown[] = [userId];
  let orgClause = "";
  if (orgFilter) {
    params.push(orgFilter);
    orgClause = ` AND v.organization_id = $2`;
  }
  const { rows: vaults } = await pool.query<{
    vault_id: string;
    vault_name: string;
    org_id: string;
    org_name: string;
    encrypted: boolean;
  }>(
    `SELECT v.id AS vault_id, v.name AS vault_name, o.id AS org_id, o.name AS org_name,
            (v.vk_check IS NOT NULL) AS encrypted
       FROM vaults v
       JOIN organization o ON o.id = v.organization_id
       JOIN member m ON m."organizationId" = o.id AND m."userId" = $1
      WHERE 1 = 1${orgClause}
      ORDER BY o.name, v.name`,
    params,
  );

  const out: WikiNoteRow[] = [];
  for (const v of vaults) {
    const whole = await readsWholeVault(pool, userId, v.vault_id);
    const readable = whole ? null : await listReadableDocsInVault(userId, v.vault_id, pool);
    if (readable && readable.size === 0) continue;

    const noteRows = readable
      ? await pool.query<{ id: string; doc_id: string; title: string | null; rel_path: string; updated_at: Date }>(
          `SELECT id, doc_id, title, rel_path, updated_at
             FROM notes
            WHERE vault_id = $1 AND deleted_at IS NULL AND doc_id = ANY($2::text[])
            ORDER BY rel_path`,
          [v.vault_id, [...readable]],
        )
      : await pool.query<{ id: string; doc_id: string; title: string | null; rel_path: string; updated_at: Date }>(
          `SELECT id, doc_id, title, rel_path, updated_at
             FROM notes
            WHERE vault_id = $1 AND deleted_at IS NULL
            ORDER BY rel_path`,
          [v.vault_id],
        );

    for (const n of noteRows.rows) {
      out.push({
        ...n,
        vault_id: v.vault_id,
        vault_name: v.vault_name,
        org_id: v.org_id,
        org_name: v.org_name,
        encrypted: v.encrypted,
      });
    }
  }
  return out;
}

async function listVaultSummaries(userId: string): Promise<VaultSummary[]> {
  const { rows } = await pool.query<{ org_id: string; org_slug: string; vault_id: string; vault_name: string }>(
    `SELECT o.id AS org_id, o.slug AS org_slug, v.id AS vault_id, v.name AS vault_name
       FROM vaults v
       JOIN organization o ON o.id = v.organization_id
       JOIN member m ON m."organizationId" = o.id AND m."userId" = $1
      ORDER BY (o.slug = 'accord-wiki') DESC, o.name, v.name`,
    [userId],
  );
  const out: VaultSummary[] = [];
  for (const r of rows) {
    const whole = await readsWholeVault(pool, userId, r.vault_id);
    if (whole) {
      const cnt = await pool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM notes WHERE vault_id = $1 AND deleted_at IS NULL`,
        [r.vault_id],
      );
      out.push({ orgId: r.org_id, orgSlug: r.org_slug, vaultName: r.vault_name, count: Number(cnt.rows[0]?.c ?? 0) });
    } else {
      const readable = await listReadableDocsInVault(userId, r.vault_id, pool);
      out.push({ orgId: r.org_id, orgSlug: r.org_slug, vaultName: r.vault_name, count: readable.size });
    }
  }
  return out;
}

async function listVaultEdges(vaultIds: string[]): Promise<WikiLinkEdge[]> {
  if (!vaultIds.length) return [];
  const { rows } = await pool.query<WikiLinkEdge>(
    `SELECT from_doc, to_title FROM note_links WHERE vault_id = ANY($1::text[])`,
    [vaultIds],
  );
  return rows;
}

export function createWikiWebRoutes(deps: { docWriter: DocWriter }): Hono {
  const app = new Hono();

  app.get("/wiki/login", async (c) => {
    const next = safeNextPath(c.req.query("next"));
    const session = await getSession(c);
    if (session) return c.redirect(next, 302);
    return c.html(loginPageHtml(next));
  });

  app.get("/wiki", async (c) => {
    const session = await getSession(c);
    if (!session) return redirectToLogin(c, "/wiki");
    c.header("Cache-Control", "no-store");

    const vaults = await listVaultSummaries(session.userId);
    const reqOrg = (c.req.query("org") ?? "").trim();
    const chosenOrg =
      vaults.find((v) => reqOrg && v.orgId === reqOrg)?.orgId ??
      vaults.find((v) => v.orgSlug === "accord-wiki")?.orgId ??
      vaults[0]?.orgId;

    const notes = chosenOrg ? await listReadableNotes(session.userId, chosenOrg) : [];
    if (notes.length > 0) {
      const pick =
        notes.find((n) => noteStem(n.rel_path).toLowerCase() === "core context") ??
        notes.find((n) => noteStem(n.rel_path).toLowerCase() === "index") ??
        notes.find((n) => noteStem(n.rel_path).toLowerCase() === "welcome") ??
        notes[0]!;
      return c.redirect(`/wiki/note/${encodeURIComponent(pick.org_id)}/${encodeURIComponent(pick.doc_id)}`, 302);
    }

    return c.html(
      renderObsidianShell({
        pageTitle: "위키",
        vaultName: vaults.find((v) => v.orgId === chosenOrg)?.vaultName ?? BRAND_NAME,
        currentOrgId: chosenOrg,
        vaults,
        userEmail: session.email,
        notes: [],
        activeNote: null,
        edges: [],
        openHref: "/open/connect",
        mainHtml: `<h1 class="doc-title">아직 볼 수 있는 위키 문서가 없어요</h1><p>Accord Wiki 데스크톱 앱을 연결하거나 볼트에 문서를 동기화해 주세요.</p>`,
      }),
    );
  });

  app.get("/wiki/find", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const org = (c.req.query("org") ?? "").trim();
    const reqUrl = new URL(c.req.url);
    const session = await getSession(c);
    if (!session) return redirectToLogin(c, `${reqUrl.pathname}${reqUrl.search}`);

    c.header("Cache-Control", "no-store");
    if (!q) return c.redirect("/wiki", 302);

    const orgFilter = org && ID_RE.test(org) ? org : undefined;
    const [notes, vaults] = await Promise.all([
      listReadableNotes(session.userId, orgFilter),
      listVaultSummaries(session.userId),
    ]);
    const vaultIds = [...new Set(notes.map((n) => n.vault_id))];
    const edges = await listVaultEdges(vaultIds);

    const matches = notes
      .map((note) => ({ note, score: scoreNoteMatch(q, note) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.note.rel_path.localeCompare(b.note.rel_path));

    if (matches.length === 1 || (matches.length > 0 && matches[0]!.score >= 90 && (matches[1]?.score ?? 0) < matches[0]!.score)) {
      const hit = matches[0]!.note;
      return c.redirect(`/wiki/note/${encodeURIComponent(hit.org_id)}/${encodeURIComponent(hit.doc_id)}`, 302);
    }

    const vaultName = notes[0]?.vault_name ?? BRAND_NAME;
    if (matches.length === 0) {
      return c.html(
        renderObsidianShell({
          pageTitle: `검색: ${q}`,
          vaultName,
          currentOrgId: orgFilter,
          vaults,
          userEmail: session.email,
          notes,
          activeNote: null,
          edges,
          openHref: "/open/connect",
          mainHtml: `<h1 class="doc-title">‘${esc(q)}’ 문서를 찾지 못했어요</h1><p>현재 ${esc(BRAND_NAME)}에 동기화된 문서 목록에 일치하는 항목이 없습니다. 왼쪽 탐색기에서 문서를 고르거나 <strong>Ctrl+K</strong>로 검색해 보세요.</p>`,
        }),
        404,
      );
    }

    const listHtml = matches
      .map(
        ({ note: n }) =>
          `<li><a href="/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}"><span>${esc(noteTitle(n))}</span><span class="state-path">${esc(n.rel_path)}</span></a></li>`,
      )
      .join("");
    return c.html(
      renderObsidianShell({
        pageTitle: `검색: ${q}`,
        vaultName,
        currentOrgId: orgFilter,
        vaults,
        userEmail: session.email,
        notes,
        activeNote: null,
        edges,
        openHref: "/open/connect",
        mainHtml: `<h1 class="doc-title">‘${esc(q)}’ 검색 결과 ${matches.length}건</h1><ul class="state-list">${listHtml}</ul>`,
      }),
    );
  });

  app.get("/wiki/note/:orgId/:docId", async (c) => {
    const orgId = c.req.param("orgId");
    const docId = c.req.param("docId");
    if (!ID_RE.test(orgId) || !ID_RE.test(docId)) {
      return c.text("Malformed link", 400);
    }
    const session = await getSession(c);
    if (!session) return redirectToLogin(c, `/wiki/note/${encodeURIComponent(orgId)}/${encodeURIComponent(docId)}`);
    c.header("Cache-Control", "no-store");

    const role = await orgRole(orgId, session.userId, pool);
    if (!role) return c.text("Forbidden", 403);

    const [vaultNotes, vaults] = await Promise.all([
      listReadableNotes(session.userId, orgId),
      listVaultSummaries(session.userId),
    ]);
    const active = vaultNotes.find((n) => n.doc_id === docId);
    if (!active) return c.text("Not found", 404);

    const perm = await effectivePermission(session.userId, active.doc_id, pool);
    if (perm === "none") return c.text("Forbidden", 403);

    const edges = await listVaultEdges([active.vault_id]);
    const openHref = `${config.deepLinkScheme}://note/${encodeURIComponent(active.org_id)}/${encodeURIComponent(active.doc_id)}`;

    if (active.encrypted) {
      return c.html(
        renderObsidianShell({
          pageTitle: noteTitle(active),
          vaultName: active.vault_name,
          currentOrgId: active.org_id,
          vaults,
          userEmail: session.email,
          notes: vaultNotes,
          activeNote: active,
          edges,
          openHref,
          mainHtml: `<h1 class="doc-title">${esc(noteTitle(active))}</h1><p>이 볼트는 종단간 암호화(E2EE)가 켜져 있어 브라우저에서는 본문을 열 수 없습니다. 상단의 <strong>앱에서 열기</strong>로 열어 주세요.</p>`,
        }),
      );
    }

    const md = (await deps.docWriter.peekContent(active.vault_id, active.doc_id)) ?? "";
    const { mainHtml } = renderNoteBody(active, md);

    return c.html(
      renderObsidianShell({
        pageTitle: noteTitle(active),
        vaultName: active.vault_name,
        currentOrgId: active.org_id,
        vaults,
        userEmail: session.email,
        notes: vaultNotes,
        activeNote: active,
        edges,
        openHref,
        mainHtml,
        canEdit: perm === "edit",
        rawMarkdown: md,
      }),
    );
  });

  app.post("/wiki/api/note/:orgId/:docId", async (c) => {
    const orgId = c.req.param("orgId");
    const docId = c.req.param("docId");
    if (!ID_RE.test(orgId) || !ID_RE.test(docId)) {
      return c.json({ error: "잘못된 문서 주소입니다." }, 400);
    }
    const session = await getSession(c);
    if (!session) return c.json({ error: "로그인이 필요합니다." }, 401);

    const role = await orgRole(orgId, session.userId, pool);
    if (!role) return c.json({ error: "권한이 없습니다." }, 403);

    const { rows } = await pool.query<WikiNoteRow>(
      `SELECT n.id, n.doc_id, n.vault_id, v.name AS vault_name, v.organization_id AS org_id,
              o.name AS org_name, n.title, n.rel_path, n.updated_at, (v.vk_check IS NOT NULL) AS encrypted
         FROM notes n
         JOIN vaults v ON v.id = n.vault_id
         JOIN organization o ON o.id = v.organization_id
        WHERE v.organization_id = $1 AND n.doc_id = $2 AND n.deleted_at IS NULL
        LIMIT 1`,
      [orgId, docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "문서를 찾을 수 없습니다." }, 404);
    if (note.encrypted) return c.json({ error: "암호화된 볼트는 웹에서 편집할 수 없습니다." }, 403);

    const perm = await effectivePermission(session.userId, note.doc_id, pool);
    if (perm !== "edit") return c.json({ error: "편집 권한이 없습니다." }, 403);

    const body = (await c.req.json().catch(() => null)) as { content?: unknown } | null;
    if (!body || typeof body.content !== "string") {
      return c.json({ error: "본문 형식이 올바르지 않습니다." }, 400);
    }

    await deps.docWriter.editContent(
      note.vault_id,
      note.doc_id,
      (current) => replacementOp(current, body.content as string),
      { userId: session.userId, source: "web" },
    );

    const rendered = renderNoteBody(note, body.content);
    return c.json({ ok: true, mainHtml: rendered.mainHtml, outlineHtml: rendered.outlineHtml });
  });

  return app;
}
