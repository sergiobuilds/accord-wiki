/**
 * Idempotent local directory → Accord Wiki (Baalda) vault sync script.
 *
 * Usage:
 *   node dist/scripts/sync-dir.js \
 *     --dir /tmp/wiki-sync \
 *     --org-slug accord-wiki \
 *     --org-name "Accord Wiki" \
 *     --owner-email jeongseung.lee@ourolabs.ai
 *
 * Ensures the target org, owner membership, unencrypted vault, and private
 * owner-only shares exist, then upserts every `.md` file into `notes` + Yjs
 * CRDT (`doc_updates`) + search/graph index (`note_index`, `note_links`).
 */
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import * as Y from "yjs";
import { closePool, pool } from "../db/pool.js";
import { indexDoc } from "../index/indexer.js";
import { replacementOp } from "../mcp/doc-writer.js";
import { appendUpdate, loadDocState } from "../yjs/persistence.js";

const SKIP_DIRS = new Set([".git", ".obsidian", ".claude", ".codex", "node_modules"]);

function arg(name: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  const val = idx >= 0 ? process.argv[idx + 1] : undefined;
  if (!val || val.startsWith("--")) {
    throw new Error(`Missing required flag: --${name}`);
  }
  return val;
}

async function collectMarkdownFiles(rootDir: string, curDir = rootDir): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(curDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(curDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectMarkdownFiles(rootDir, full)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const rel = path.relative(rootDir, full).split(path.sep).join("/").normalize("NFC");
      out.push(rel);
    }
  }
  out.sort((a, b) => a.localeCompare(b, "ko"));
  return out;
}

function stemOf(relPath: string): string {
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3).trim() : name.trim();
}

async function ensurePrivateOrgVault(opts: {
  orgSlug: string;
  orgName: string;
  ownerEmail: string;
}): Promise<{ ownerId: string; orgId: string; vaultId: string }> {
  const userRes = await pool.query<{ id: string }>(
    `SELECT id FROM "user" WHERE lower(email) = lower($1) LIMIT 1`,
    [opts.ownerEmail],
  );
  const ownerId = userRes.rows[0]?.id;
  if (!ownerId) {
    throw new Error(`Owner user not found: ${opts.ownerEmail}`);
  }

  let orgId: string;
  const orgRes = await pool.query<{ id: string }>(
    `SELECT id FROM organization WHERE slug = $1 LIMIT 1`,
    [opts.orgSlug],
  );
  if (orgRes.rows[0]?.id) {
    orgId = orgRes.rows[0].id;
  } else {
    orgId = randomUUID();
    await pool.query(
      `INSERT INTO organization (id, name, slug, "createdAt") VALUES ($1, $2, $3, now())`,
      [orgId, opts.orgName, opts.orgSlug],
    );
  }

  await pool.query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'owner', now())
     ON CONFLICT ("organizationId", "userId") DO NOTHING`,
    [randomUUID(), orgId, ownerId],
  );

  let vaultId: string;
  const vaultRes = await pool.query<{ id: string; vk_check: Buffer | null }>(
    `SELECT id, vk_check FROM vaults WHERE organization_id = $1 LIMIT 1`,
    [orgId],
  );
  if (vaultRes.rows[0]?.id) {
    if (vaultRes.rows[0].vk_check !== null) {
      throw new Error(`Vault ${vaultRes.rows[0].id} is E2EE encrypted; cannot sync plaintext notes`);
    }
    vaultId = vaultRes.rows[0].id;
  } else {
    vaultId = randomUUID();
    await pool.query(
      `INSERT INTO vaults (id, organization_id, name) VALUES ($1, $2, $3)`,
      [vaultId, orgId, opts.orgName],
    );
  }

  // Ensure private owner-only shares (matches OUROLABS pattern: org denied + owner edit).
  const ensureShare = async (principalType: "org" | "user", principalId: string, permission: string) => {
    const existing = await pool.query(
      `SELECT 1 FROM shares
        WHERE org_id = $1 AND resource_type = 'vault' AND resource_id = $1
          AND principal_type = $2 AND principal_id = $3
        LIMIT 1`,
      [orgId, principalType, principalId],
    );
    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
         VALUES ($1, $2, 'vault', $2, $3, $4, $5, $6)`,
        [randomUUID(), orgId, principalType, principalId, permission, ownerId],
      );
    }
  };
  await ensureShare("org", orgId, "denied");
  await ensureShare("user", ownerId, "edit");

  return { ownerId, orgId, vaultId };
}

async function ensureFolder(
  vaultId: string,
  ownerId: string,
  folderPath: string,
  cache: Map<string, string>,
): Promise<string> {
  const hit = cache.get(folderPath);
  if (hit) return hit;

  const existing = await pool.query<{ id: string }>(
    `SELECT id FROM folders WHERE vault_id = $1 AND lower(path) = lower($2) LIMIT 1`,
    [vaultId, folderPath],
  );
  if (existing.rows[0]?.id) {
    cache.set(folderPath, existing.rows[0].id);
    return existing.rows[0].id;
  }

  const slash = folderPath.lastIndexOf("/");
  const parentId = slash > 0 ? await ensureFolder(vaultId, ownerId, folderPath.slice(0, slash), cache) : null;
  const name = slash > 0 ? folderPath.slice(slash + 1) : folderPath;
  const id = randomUUID();
  await pool.query(
    `INSERT INTO folders (id, vault_id, parent_id, name, path, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, vaultId, parentId, name, folderPath, ownerId],
  );
  cache.set(folderPath, id);
  return id;
}

async function main() {
  const dir = path.resolve(arg("dir"));
  const orgSlug = arg("org-slug");
  const orgName = arg("org-name");
  const ownerEmail = arg("owner-email");

  const { ownerId, orgId, vaultId } = await ensurePrivateOrgVault({ orgSlug, orgName, ownerEmail });
  const files = await collectMarkdownFiles(dir);
  const folderCache = new Map<string, string>();

  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const relPath of files) {
    const slash = relPath.lastIndexOf("/");
    const folderId = slash > 0 ? await ensureFolder(vaultId, ownerId, relPath.slice(0, slash), folderCache) : null;
    const title = stemOf(relPath);
    const fullPath = path.join(dir, relPath);
    const content = (await readFile(fullPath, "utf8")).replace(/\r\n/g, "\n");

    const found = await pool.query<{ id: string; doc_id: string }>(
      `SELECT id, doc_id FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL LIMIT 1`,
      [vaultId, relPath],
    );

    if (!found.rows[0]) {
      const docId = randomUUID();
      await pool.query(
        `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $1, $6)`,
        [docId, vaultId, folderId, title, relPath, ownerId],
      );
      const doc = new Y.Doc();
      try {
        if (content.length > 0) doc.getText("content").insert(0, content);
        await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
      } finally {
        doc.destroy();
      }
      await indexDoc(docId);
      created += 1;
      continue;
    }

    const { id, doc_id: docId } = found.rows[0];
    const doc = new Y.Doc();
    try {
      const state = await loadDocState(docId);
      if (state && state.byteLength > 0) {
        Y.applyUpdate(doc, state);
      }
      const text = doc.getText("content");
      const current = text.toString();
      if (current === content) {
        unchanged += 1;
        continue;
      }
      const beforeSv = Y.encodeStateVector(doc);
      const ops = replacementOp(current, content);
      doc.transact(() => {
        for (const op of ops) {
          if (op.deleteLength > 0) text.delete(op.index, op.deleteLength);
          if (op.insert.length > 0) text.insert(op.index, op.insert);
        }
      }, "sync-dir");
      const delta = Y.encodeStateAsUpdate(doc, beforeSv);
      if (delta.byteLength > 0) {
        await appendUpdate(docId, delta);
      }
      await pool.query(
        `UPDATE notes SET folder_id = $2, title = $3, updated_at = now() WHERE id = $1`,
        [id, folderId, title],
      );
      await indexDoc(docId);
      updated += 1;
    } finally {
      doc.destroy();
    }
  }

  console.log(JSON.stringify({ vaultId, orgId, totalFiles: files.length, created, updated, unchanged }));
}

main()
  .catch((err) => {
    console.error("[sync-dir] failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
