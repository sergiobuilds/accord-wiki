import { Hono } from "hono";
import type { Context } from "hono";
import { pool } from "../../db/pool.js";
import { BRAND_NAME } from "../../brand.js";
import { WORDMARK_INK_DATA_URI } from "../../brand-assets.js";
import { config } from "../../config.js";
import { googleEnabled, microsoftEnabled } from "../../auth/auth.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault, readsWholeVault } from "../../permissions/vault-docs.js";
import { renderNoteHtml } from "../../render/note-html.js";
import { FONT_FACE_CSS } from "../fonts.js";
import { esc, page } from "../pages.js";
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

/** Allow only relative `/wiki` redirects (never external URLs or protocol-relative `//`). */
export function safeNextPath(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s || !s.startsWith("/wiki") || s.startsWith("//") || s.includes("\\")) return "/wiki";
  return s;
}

function noteStem(relPath: string): string {
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).trim();
}

/** Higher score = closer match. 0 means no match. */
export function scoreNoteMatch(
  rawQuery: string,
  note: Pick<WikiNoteRow, "title" | "rel_path">,
): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 0;
  const stem = noteStem(note.rel_path).toLowerCase();
  const title = (note.title ?? "").trim().toLowerCase();
  const rel = note.rel_path.toLowerCase();

  if (stem === q) return 100;
  if (title === q) return 90;
  if (stem.startsWith(q)) return 75;
  if (title.startsWith(q)) return 65;
  if (stem.includes(q)) return 50;
  if (title.includes(q)) return 40;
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

const WIKI_CSS = `
  :root {
    color-scheme: light;
    --bg-page: #fcf9f7; --bg-sheet: #ffffff; --bg-soft: #f7f4f1;
    --ink: #030302; --ink-soft: #404040; --ink-muted: #737373; --ink-faint: #a3a3a3;
    --border: rgba(3, 3, 2, 0.08); --violet: #7c5cff; --violet-tint: rgba(124, 92, 255, 0.08);
    --display: "Radio Canada Big", "Inter", -apple-system, BlinkMacSystemFont, sans-serif;
    --mono: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: var(--bg-page); color: var(--ink-soft);
         font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
         font-size: 16px; line-height: 1.7; -webkit-font-smoothing: antialiased; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 18px 24px 48px; }
  .topbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 8px 2px 20px; }
  a.brand { display: inline-flex; align-items: center; gap: 8px; text-decoration: none; color: var(--ink); font-weight: 600; }
  a.brand img { height: 18px; width: auto; display: block; }
  .search-form { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 200px; max-width: 420px; margin-left: auto; }
  .search-form input { flex: 1; height: 36px; border-radius: 999px; border: 1px solid var(--border); background: #fff;
                       padding: 0 14px; font-size: 14px; color: var(--ink); outline: none; }
  .search-form input:focus { border-color: var(--violet); }
  .search-form button { height: 36px; padding: 0 14px; border-radius: 999px; border: 1px solid var(--border);
                        background: var(--bg-sheet); color: var(--ink); font-size: 13px; font-weight: 500; cursor: pointer; }
  .search-form button:hover { background: var(--bg-soft); }
  a.open-app, a.pill { display: inline-flex; align-items: center; height: 36px; padding: 0 16px; border-radius: 999px;
                       text-decoration: none; font-weight: 500; font-size: 13.5px; white-space: nowrap; }
  a.open-app { background: var(--ink); color: #fff; }
  a.open-app:hover { background: #262624; }
  a.pill { border: 1px solid var(--border); background: #fff; color: var(--ink); }
  a.pill:hover { background: var(--bg-soft); }
  main { background: var(--bg-sheet); border: 1px solid var(--border); border-radius: 20px; padding: 40px 56px 52px; }
  @media (max-width: 720px) {
    .wrap { padding: 12px 14px 36px; }
    main { padding: 24px 20px 32px; border-radius: 16px; }
    .search-form { margin-left: 0; max-width: none; width: 100%; order: 3; }
  }
  .crumb { font-family: var(--mono); font-size: 12px; color: var(--ink-muted); margin-bottom: 12px; word-break: break-all; }
  h1.doc-title { font-family: var(--display); color: var(--ink); font-size: clamp(1.75rem, 3.5vw, 2.3rem);
                 line-height: 1.15; letter-spacing: -0.025em; margin: 0 0 24px; font-weight: 600; }
  .vault-group { margin-top: 26px; }
  .vault-group:first-of-type { margin-top: 8px; }
  .vault-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
                border-bottom: 1px solid var(--border); padding-bottom: 8px; margin-bottom: 10px; }
  .vault-head h2 { margin: 0; font-family: var(--display); font-size: 1.1rem; color: var(--ink); }
  .vault-meta { font-family: var(--mono); font-size: 12px; color: var(--ink-muted); }
  ul.note-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
  ul.note-list a { display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
                   padding: 9px 12px; border-radius: 10px; text-decoration: none; color: var(--ink); }
  ul.note-list a:hover { background: var(--bg-soft); }
  .note-name { font-weight: 500; }
  .note-path { font-family: var(--mono); font-size: 12px; color: var(--ink-muted); text-align: right; word-break: break-all; }
  .empty { padding: 28px 0; color: var(--ink-muted); }
  .empty h1 { font-size: 1.35rem; color: var(--ink); margin: 0 0 8px; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 18px; }
  article > :first-child { margin-top: 0; }
  article h1, article h2, article h3, article h4 { font-family: var(--display); color: var(--ink);
                                                  font-weight: 600; line-height: 1.25; margin: 1.6em 0 0.5em; }
  article p, article ul, article ol { margin: 0 0 1em; }
  article ul, article ol { padding-left: 1.4em; }
  article img { display: block; max-width: 100%; height: auto; border-radius: 12px; margin: 0.4em 0 1em; }
  article hr { border: 0; border-top: 1px solid var(--border); margin: 2em 0; }
  article a { color: var(--violet); text-decoration: underline; text-underline-offset: 3px; }
  a.wikilink, .wikilink { display: inline-block; color: var(--violet); background: var(--violet-tint);
                          padding: 0.05em 0.45em; border-radius: 6px; font-weight: 500; text-decoration: none; }
  a.wikilink:hover { background: rgba(124, 92, 255, 0.16); }
  article pre { background: var(--bg-soft); border: 1px solid var(--border); padding: 14px 16px;
                border-radius: 12px; overflow-x: auto; font-size: 0.86em; line-height: 1.55; }
  article code { background: var(--bg-soft); padding: 0.1em 0.35em; border-radius: 5px; font-size: 0.86em; font-family: var(--mono); }
  article pre code { background: none; padding: 0; }
  article blockquote { margin: 0 0 1em; padding: 12px 18px; border-left: 3px solid var(--violet);
                       background: #faf8ff; border-radius: 0 12px 12px 0; color: var(--ink-soft); }
  .md-table { margin: 14px 0 1em; overflow-x: auto; border: 1px solid var(--border); border-radius: 12px; }
  .md-table table { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 0.92em; }
  .md-table th, .md-table td { border-bottom: 1px solid var(--border); padding: 8px 12px; text-align: left; }
  .md-table th { background: var(--bg-soft); font-weight: 600; color: var(--ink); }
  footer { text-align: center; margin-top: 24px; font-family: var(--mono); font-size: 11px; color: var(--ink-faint); }
  footer a { color: var(--ink-muted); text-decoration: none; }
`;

function wikiShell(opts: {
  title: string;
  inner: string;
  query?: string;
  openHref?: string;
  showBack?: boolean;
}): string {
  const q = esc(opts.query ?? "");
  const back = opts.showBack ? `<a class="pill" href="/wiki">← 목록</a>` : "";
  const open = opts.openHref
    ? `<a class="open-app" href="${esc(opts.openHref)}">앱에서 열기</a>`
    : `<a class="pill" href="/open/connect">데스크톱 연결</a>`;
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${esc(opts.title)} · ${esc(BRAND_NAME)}</title>
<style>${FONT_FACE_CSS}
${WIKI_CSS}</style>
</head>
<body>
<div class="wrap">
<header class="topbar">
  <a class="brand" href="/wiki"><img src="${WORDMARK_INK_DATA_URI}" alt="${esc(BRAND_NAME)}" /></a>
  ${back}
  <form class="search-form" method="GET" action="/wiki/find">
    <input type="search" name="q" value="${q}" placeholder="위키 문서 검색 (예: 김대리)" aria-label="위키 문서 검색" />
    <button type="submit">검색</button>
  </form>
  ${open}
</header>
<main>
${opts.inner}
</main>
<footer>${esc(BRAND_NAME)} Web Viewer · <a href="/">서버 홈</a></footer>
</div>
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

export function createWikiWebRoutes(deps: { docWriter: DocWriter }): Hono {
  const app = new Hono();

  app.get("/wiki/login", async (c) => {
    const next = safeNextPath(c.req.query("next"));
    const session = await getSession(c);
    if (session) return c.redirect(next, 302);

    const google = googleEnabled
      ? `<button type="button" data-provider="google" data-label="Google" class="btn ghost">Google로 계속하기</button>`
      : "";
    const microsoft = microsoftEnabled
      ? `<button type="button" data-provider="microsoft" data-label="Microsoft" class="btn ghost">Microsoft로 계속하기</button>`
      : "";
    const social = google || microsoft ? `<div class="divider">또는</div>${google}${microsoft}` : "";

    const body = `
      <h1>${esc(BRAND_NAME)} 웹 열람 로그인</h1>
      <p class="sub">Accord에서 연결된 위키 문서를 브라우저에서 바로 확인합니다.</p>
      <div id="err" class="err" style="display:none"></div>
      <form id="f" autocomplete="on">
        <label for="email">이메일</label>
        <input id="email" type="email" required autocomplete="username" autofocus />
        <label for="password">비밀번호</label>
        <input id="password" type="password" required autocomplete="current-password" />
        <button type="submit" class="primary">로그인</button>
      </form>
      ${social}
      <p class="foot"><a class="plain" href="/">← 서버 홈으로</a></p>
      <script>
        const NEXT = ${JSON.stringify(next).replace(/</g, "\\u003c")};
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
      </script>`;
    return c.html(page({ title: "로그인", body }));
  });

  app.get("/wiki", async (c) => {
    const session = await getSession(c);
    if (!session) return redirectToLogin(c, "/wiki");

    c.header("Cache-Control", "no-store");
    const notes = await listReadableNotes(session.userId);
    const groups = new Map<string, { name: string; orgName: string; encrypted: boolean; items: WikiNoteRow[] }>();
    for (const n of notes) {
      const g = groups.get(n.vault_id) ?? {
        name: n.vault_name,
        orgName: n.org_name,
        encrypted: n.encrypted,
        items: [],
      };
      g.items.push(n);
      groups.set(n.vault_id, g);
    }

    const body =
      groups.size === 0
        ? `<div class="empty"><h1>아직 볼 수 있는 위키 문서가 없어요</h1><p>Accord Wiki 데스크톱 앱을 연결하거나 볼트에 문서를 동기화해 주세요.</p><div class="actions"><a class="open-app" href="/open/connect">데스크톱 앱 연결</a></div></div>`
        : [...groups.values()]
            .map((g) => {
              const tag = g.encrypted ? " · E2EE 암호화됨(앱 열람 전용)" : "";
              const items = g.items
                .map(
                  (n) =>
                    `<li><a href="/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}"><span class="note-name">${esc(noteTitle(n))}</span><span class="note-path">${esc(n.rel_path)}</span></a></li>`,
                )
                .join("");
              return `<section class="vault-group"><div class="vault-head"><h2>${esc(g.name)}</h2><span class="vault-meta">${esc(g.orgName)} · ${g.items.length}개${esc(tag)}</span></div><ul class="note-list">${items}</ul></section>`;
            })
            .join("");

    return c.html(
      wikiShell({
        title: "위키 목록",
        inner: `<h1 class="doc-title">위키 문서</h1>${body}`,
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
    const notes = await listReadableNotes(session.userId, orgFilter);
    const matches = notes
      .map((note) => ({ note, score: scoreNoteMatch(q, note) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.note.rel_path.localeCompare(b.note.rel_path));

    if (matches.length === 1 || (matches.length > 0 && matches[0]!.score >= 90 && (matches[1]?.score ?? 0) < matches[0]!.score)) {
      const hit = matches[0]!.note;
      return c.redirect(`/wiki/note/${encodeURIComponent(hit.org_id)}/${encodeURIComponent(hit.doc_id)}`, 302);
    }

    if (matches.length === 0) {
      const inner = `<div class="empty">
        <h1>‘${esc(q)}’ 문서를 아직 찾지 못했어요</h1>
        <p>현재 ${esc(BRAND_NAME)}에 동기화된 문서 목록에 일치하는 항목이 없습니다. 데스크톱 앱에서 해당 이름의 노트를 추가하거나 다른 키워드로 검색해 보세요.</p>
        <div class="actions">
          <a class="pill" href="/wiki">← 전체 문서 보기</a>
          <a class="open-app" href="/open/connect">데스크톱 앱 연결</a>
        </div>
      </div>`;
      return c.html(wikiShell({ title: `검색: ${q}`, inner, query: q, showBack: true }), 404);
    }

    const items = matches
      .map(
        ({ note: n }) =>
          `<li><a href="/wiki/note/${encodeURIComponent(n.org_id)}/${encodeURIComponent(n.doc_id)}"><span class="note-name">${esc(noteTitle(n))}</span><span class="note-path">${esc(n.vault_name)} / ${esc(n.rel_path)}</span></a></li>`,
      )
      .join("");
    const inner = `<h1 class="doc-title">‘${esc(q)}’ 검색 결과 ${matches.length}건</h1><ul class="note-list">${items}</ul>`;
    return c.html(wikiShell({ title: `검색: ${q}`, inner, query: q, showBack: true }));
  });

  app.get("/wiki/note/:orgId/:docId", async (c) => {
    const orgId = c.req.param("orgId");
    const docId = c.req.param("docId");
    if (!ID_RE.test(orgId) || !ID_RE.test(docId)) {
      return c.html(wikiShell({ title: "잘못된 주소", inner: `<div class="empty"><h1>잘못된 문서 주소예요</h1></div>`, showBack: true }), 400);
    }
    const session = await getSession(c);
    if (!session) return redirectToLogin(c, `/wiki/note/${encodeURIComponent(orgId)}/${encodeURIComponent(docId)}`);

    c.header("Cache-Control", "no-store");
    const role = await orgRole(orgId, session.userId, pool);
    if (!role) {
      return c.html(
        wikiShell({ title: "접근 권한 없음", inner: `<div class="empty"><h1>이 볼트를 볼 권한이 없어요</h1></div>`, showBack: true }),
        403,
      );
    }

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
    if (!note) {
      return c.html(
        wikiShell({ title: "문서 없음", inner: `<div class="empty"><h1>문서를 찾을 수 없어요</h1><p>삭제되었거나 이동된 문서일 수 있습니다.</p></div>`, showBack: true }),
        404,
      );
    }

    const whole = await readsWholeVault(pool, session.userId, note.vault_id);
    if (!whole) {
      const perm = await effectivePermission(session.userId, note.doc_id, pool);
      if (perm === "none") {
        return c.html(
          wikiShell({ title: "접근 권한 없음", inner: `<div class="empty"><h1>이 문서를 볼 권한이 없어요</h1></div>`, showBack: true }),
          403,
        );
      }
    }

    const openHref = `${config.deepLinkScheme}://note/${encodeURIComponent(note.org_id)}/${encodeURIComponent(note.doc_id)}`;
    const title = noteTitle(note);

    if (note.encrypted) {
      const inner = `<div class="crumb">${esc(note.vault_name)} / ${esc(note.rel_path)}</div>
        <h1 class="doc-title">${esc(title)}</h1>
        <div class="empty">
          <p>이 볼트는 종단간 암호화(E2EE)가 켜져 있어 브라우저에서는 본문을 열 수 없습니다. ${esc(BRAND_NAME)} 데스크톱 앱에서 열어 주세요.</p>
          <div class="actions"><a class="open-app" href="${esc(openHref)}">앱에서 열기</a></div>
        </div>`;
      return c.html(wikiShell({ title, inner, openHref, showBack: true }));
    }

    const md = (await deps.docWriter.peekContent(note.vault_id, note.doc_id)) ?? "";
    const rendered = renderNoteHtml(md, {
      notePath: note.rel_path,
      assetUrl: () => null,
    });
    const bodyHtml = linkifyWikiHtml(rendered.bodyHtml, note.org_id);
    const inner = `<div class="crumb">${esc(note.vault_name)} / ${esc(note.rel_path)}</div>
      <h1 class="doc-title">${esc(title)}</h1>
      <article>${bodyHtml || '<p class="empty">아직 본문이 비어 있습니다.</p>'}</article>`;
    return c.html(wikiShell({ title, inner, openHref, showBack: true }));
  });

  return app;
}
