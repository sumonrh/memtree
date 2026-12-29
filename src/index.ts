import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { Card, Visibility, daysSinceIso, listMarkdownFiles, nowSecs, parseCardMd, slugify } from "./vault";

export interface SearchHit {
  id: string;
  title: string;
  project: string;
  cardType: string;
  status: string;
  visibility: string;
  score: number;
  via: "reflex-fts5" | "hebbian-link" | "wikilink";
  snippet: string;
  relPath: string;
  skillPath?: string;
  triggerWhen?: string;
  lastVerified?: string;
  author?: string;
  stale?: boolean;
}

export interface VaultStats {
  totalCards: number;
  activeCards: number;
  supersededCards: number;
  profiles: number;
  privateProfiles: number;
  skills: number;
  hebbianEdges: number;
  projects: Array<{ project: string; count: number; visibility: string }>;
  indexBytes: number;
  markdownBytes: number;
}

const STOP_WORDS = new Set([
  "a",
  "about",
  "again",
  "all",
  "also",
  "am",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "here",
  "him",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "may",
  "me",
  "might",
  "more",
  "most",
  "my",
  "no",
  "not",
  "of",
  "off",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "same",
  "shall",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "too",
  "under",
  "up",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SMALL_VAULT_FULL_STAT_THRESHOLD = 200;

function extractSymbolTokens(text: string): string[] {
  const out: string[] = [];
  const norm = text.normalize("NFC").toLowerCase();
  for (const m of norm.matchAll(/([a-z0-9])\+\+/g)) {
    out.push(`${m[1]}pp`);
  }
  for (const m of norm.matchAll(/([a-z0-9])#/g)) {
    out.push(`${m[1]}sharp`);
  }
  return out;
}

function extractCjkTokens(text: string, includeUnigrams: boolean): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFC").matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        out.push(run.slice(i, i + 2));
      }
      if (includeUnigrams) {
        for (const ch of run) out.push(ch);
      }
    }
  }
  return out;
}

export function buildSearchAux(title: string, tags: string, body: string): string {
  const combined = `${title} ${tags} ${body}`;
  const tokens = new Set<string>();
  for (const t of extractSymbolTokens(combined)) tokens.add(t);
  for (const t of extractCjkTokens(combined, true)) tokens.add(t);
  return [...tokens].join(" ");
}

function ensureColumn(db: Database, table: string, col: string, ddl: string): void {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  }
}

export function openDb(home: string): Database {
  const idxDir = path.join(home, ".index");
  fs.mkdirSync(idxDir, { recursive: true });
  const dbPath = path.join(idxDir, "memtree.sqlite3");
  const db = new Database(dbPath, { create: true });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS cards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      project TEXT NOT NULL,
      card_type TEXT NOT NULL,
      status TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'public',
      tags TEXT NOT NULL,
      links TEXT NOT NULL,
      supersedes TEXT,
      updated INTEGER NOT NULL,
      applies_to TEXT NOT NULL DEFAULT '',
      skill_path TEXT,
      trigger_when TEXT,
      version TEXT,
      last_verified TEXT,
      author TEXT,
      body TEXT NOT NULL,
      rel_path TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cards_project_status ON cards(project, status, visibility);
    CREATE INDEX IF NOT EXISTS idx_cards_type_proj ON cards(card_type, project);
    CREATE TABLE IF NOT EXISTS edges (
      src TEXT NOT NULL,
      dst TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      kind TEXT NOT NULL DEFAULT 'hebbian',
      last_used INTEGER NOT NULL,
      PRIMARY KEY (src, dst)
    );
    CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src, weight DESC);
    CREATE TABLE IF NOT EXISTS indexed_files (
      rel_path TEXT PRIMARY KEY,
      mtime_ns TEXT NOT NULL,
      size INTEGER NOT NULL,
      card_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      val TEXT NOT NULL
    );
  `);

  ensureColumn(db, "cards", "visibility", "TEXT NOT NULL DEFAULT 'public'");
  ensureColumn(db, "cards", "applies_to", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "cards", "skill_path", "TEXT");
  ensureColumn(db, "cards", "trigger_when", "TEXT");
  ensureColumn(db, "cards", "version", "TEXT");
  ensureColumn(db, "cards", "last_verified", "TEXT");
  ensureColumn(db, "cards", "author", "TEXT");

  // Ensure cards_fts has the 5-column schema (including search_aux for CJK/symbol tokens)
  const ftsCols = db.query("PRAGMA table_info(cards_fts)").all() as Array<{ name: string }>;
  const needsFtsUpgrade = ftsCols.length > 0 && !ftsCols.some((c) => c.name === "search_aux");
  if (needsFtsUpgrade) {
    db.exec("DROP TABLE cards_fts; DELETE FROM indexed_files; DELETE FROM sync_meta;");
  }
  if (ftsCols.length === 0 || needsFtsUpgrade) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
        id UNINDEXED,
        title,
        tags,
        body,
        search_aux,
        tokenize='porter unicode61'
      );
    `);
  }

  return db;
}

function encodeAppliesTo(arr: string[]): string {
  if (!arr.length) return "";
  return `|${arr.join("|")}|`;
}

function decodeAppliesTo(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw.split("|").filter(Boolean);
}

function statFileStamp(fullPath: string): { mtimeNs: string; size: number } | null {
  try {
    const st = fs.statSync(fullPath, { bigint: true });
    return { mtimeNs: st.mtimeNs.toString(), size: Number(st.size) };
  } catch {
    return null;
  }
}

function computeGitStamp(home: string): string {
  const gitDir = path.join(home, ".git");
  if (!fs.existsSync(gitDir)) return "";
  const parts: string[] = [];
  for (const rel of ["HEAD", "index", "FETCH_HEAD"]) {
    const st = statFileStamp(path.join(gitDir, rel));
    if (st) parts.push(`${rel}:${st.mtimeNs}:${st.size}`);
  }
  try {
    const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    parts.push(`head=${headRaw}`);
    if (headRaw.startsWith("ref:")) {
      const refPath = path.join(gitDir, headRaw.slice(4).trim());
      const refSt = statFileStamp(refPath);
      if (refSt) parts.push(`ref:${refSt.mtimeNs}:${refSt.size}`);
    }
  } catch {}
  return parts.join("|");
}

function collectDirStamps(home: string): Record<string, string> {
  const stamps: Record<string, string> = {};
  const recordDir = (relDir: string) => {
    const st = statFileStamp(path.join(home, relDir));
    if (st) stamps[relDir] = st.mtimeNs;
  };
  recordDir("projects");
  recordDir("skills");
  const projRoot = path.join(home, "projects");
  if (fs.existsSync(projRoot)) {
    for (const ent of fs.readdirSync(projRoot, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        recordDir(`projects/${ent.name}`);
      }
    }
  }
  return stamps;
}

function readSyncMeta(db: Database, key: string): string {
  const row = db.query("SELECT val FROM sync_meta WHERE key = ? LIMIT 1").get(key) as { val: string } | null;
  return row?.val || "";
}

function writeSyncMeta(db: Database, key: string, val: string): void {
  db.query("INSERT OR REPLACE INTO sync_meta (key, val) VALUES (?, ?)").run(key, val);
}

function touchDirStampInMeta(db: Database, home: string, relFilePath: string): void {
  const raw = readSyncMeta(db, "dir_stamps");
  if (!raw) return;
  try {
    const map = JSON.parse(raw) as Record<string, string>;
    const relDir = path.posix.dirname(relFilePath.replace(/\\/g, "/"));
    const st = statFileStamp(path.join(home, relDir));
    if (st) map[relDir] = st.mtimeNs;
    if (relDir.startsWith("projects/")) {
      const pSt = statFileStamp(path.join(home, "projects"));
      if (pSt) map["projects"] = pSt.mtimeNs;
    }
    writeSyncMeta(db, "dir_stamps", JSON.stringify(map));
  } catch {}
}

export function upsertCard(db: Database, c: Card, home?: string): void {
  const tagsStr = [c.tags.join(" "), c.triggerWhen || "", c.skillPath || ""].filter(Boolean).join(" ");
  const linksStr = c.links.join("|");
  const appliesStr = encodeAppliesTo(c.appliesTo);
  const searchAux = buildSearchAux(c.title, tagsStr, c.body);
  db.query(
    `INSERT OR REPLACE INTO cards
       (id, title, project, card_type, status, visibility, tags, links, supersedes, updated, applies_to, skill_path, trigger_when, version, last_verified, author, body, rel_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    c.id,
    c.title,
    c.project,
    c.cardType,
    c.status,
    c.visibility,
    tagsStr,
    linksStr,
    c.supersedes,
    c.updated,
    appliesStr,
    c.skillPath,
    c.triggerWhen,
    c.version,
    c.lastVerified,
    c.author,
    c.body,
    c.relPath
  );
  db.query("DELETE FROM cards_fts WHERE id = ?").run(c.id);
  db.query("INSERT INTO cards_fts (id, title, tags, body, search_aux) VALUES (?, ?, ?, ?, ?)").run(
    c.id,
    c.title,
    tagsStr,
    c.body,
    searchAux
  );

  // Immediately update superseded target in SQLite so stale decisions stop appearing right away!
  if (c.supersedes) {
    db.query("UPDATE cards SET status = 'superseded', updated = ? WHERE id = ?").run(c.updated, c.supersedes);
    if (home) {
      const supRow = db.query("SELECT rel_path FROM cards WHERE id = ? LIMIT 1").get(c.supersedes) as {
        rel_path: string;
      } | null;
      if (supRow) {
        const supStamp = statFileStamp(path.join(home, supRow.rel_path));
        if (supStamp) {
          db.query("INSERT OR REPLACE INTO indexed_files (rel_path, mtime_ns, size, card_id) VALUES (?, ?, ?, ?)").run(
            supRow.rel_path,
            supStamp.mtimeNs,
            supStamp.size,
            c.supersedes
          );
        }
      }
    }
  }

  if (home) {
    const stamp = statFileStamp(path.join(home, c.relPath));
    if (stamp) {
      db.query("INSERT OR REPLACE INTO indexed_files (rel_path, mtime_ns, size, card_id) VALUES (?, ?, ?, ?)").run(
        c.relPath,
        stamp.mtimeNs,
        stamp.size,
        c.id
      );
    }
    touchDirStampInMeta(db, home, c.relPath);
  }
}

export function deleteCardFromIndex(db: Database, id: string, home?: string, relPath?: string): void {
  db.query("DELETE FROM cards WHERE id = ?").run(id);
  db.query("DELETE FROM cards_fts WHERE id = ?").run(id);
  db.query("DELETE FROM edges WHERE src = ? OR dst = ?").run(id, id);
  db.query("DELETE FROM indexed_files WHERE card_id = ?").run(id);
  if (home && relPath) {
    touchDirStampInMeta(db, home, relPath);
  }
}

function listMarkdownFilesInDir(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".md") && ent.name !== "GOAL.md") {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

/**
 * Incrementally synchronizes the SQLite index with Markdown files on disk.
 * Fast O(directories) path for large vaults:
 * - Checks .git/HEAD & .git/index stamp (detects `git pull` / `checkout` / `merge`)
 * - Checks directory mtimeNs for `projects/`, `skills/`, and each `projects/<slug>/` (detects any file add/delete)
 * - Always checks every `projects/<slug>/PROJECT.md` (detects hand-edited visibility/status immediately)
 * - On small vaults (<= 200 indexed files), stats all files directly (<2ms) so in-place edits are caught too.
 */
export function syncIndex(
  home: string,
  existingDb?: Database,
  opts: { forceFullScan?: boolean } = {}
): { addedOrUpdated: number; deleted: number } {
  const ownDb = !existingDb;
  const db = existingDb || openDb(home);
  try {
    const indexedCount = (db.query("SELECT COUNT(*) AS n FROM indexed_files").get() as any)?.n || 0;
    const prevGitStamp = readSyncMeta(db, "git_stamp");
    const currGitStamp = computeGitStamp(home);
    const prevDirRaw = readSyncMeta(db, "dir_stamps");
    const prevDirs: Record<string, string> = prevDirRaw ? (() => { try { return JSON.parse(prevDirRaw); } catch { return {}; } })() : {};
    const currDirs = collectDirStamps(home);

    const gitChanged = Boolean(currGitStamp !== prevGitStamp);
    const dirtyDirs = new Set<string>();
    const removedDirs = new Set<string>();

    for (const [d, mtime] of Object.entries(currDirs)) {
      if (prevDirs[d] !== mtime) dirtyDirs.add(d);
    }
    for (const d of Object.keys(prevDirs)) {
      if (!(d in currDirs)) removedDirs.add(d);
    }

    const doFullScan =
      Boolean(opts.forceFullScan) ||
      indexedCount === 0 ||
      indexedCount <= SMALL_VAULT_FULL_STAT_THRESHOLD ||
      !prevDirRaw ||
      gitChanged ||
      dirtyDirs.has("projects");

    // Always inspect PROJECT.md files (only 1 per project!) so hand-edited privacy/status is detected in <0.5ms
    const dirty: Array<{ fullPath: string; relPath: string; mtimeNs: string; size: number; prevCardId?: string }> = [];
    const deleted: Array<{ relPath: string; cardId: string }> = [];

    if (doFullScan) {
      const diskFiles = listMarkdownFiles(home);
      const indexedRows = db
        .query("SELECT rel_path, mtime_ns, size, card_id FROM indexed_files")
        .all() as Array<{ rel_path: string; mtime_ns: string; size: number; card_id: string }>;
      const indexedMap = new Map(indexedRows.map((r) => [r.rel_path, r]));
      const seenRel = new Set<string>();

      for (const fullPath of diskFiles) {
        const relPath = path.relative(home, fullPath).replace(/\\/g, "/");
        seenRel.add(relPath);
        const stamp = statFileStamp(fullPath);
        if (!stamp) continue;
        const prev = indexedMap.get(relPath);
        if (!prev || prev.mtime_ns !== stamp.mtimeNs || prev.size !== stamp.size) {
          dirty.push({
            fullPath,
            relPath,
            mtimeNs: stamp.mtimeNs,
            size: stamp.size,
            prevCardId: prev?.card_id,
          });
        }
      }
      for (const [relPath, row] of indexedMap.entries()) {
        if (!seenRel.has(relPath)) {
          deleted.push({ relPath, cardId: row.card_id });
        }
      }
    } else {
      // Fast O(dirs) incremental path for large vaults (>200 cards)
      const getIndexedByRel = db.query("SELECT rel_path, mtime_ns, size, card_id FROM indexed_files WHERE rel_path = ? LIMIT 1");
      const checkedRels = new Set<string>();

      // 1. Check all PROJECT.md files (O(P))
      for (const d of Object.keys(currDirs)) {
        if (!d.startsWith("projects/")) continue;
        const relPath = `${d}/PROJECT.md`;
        checkedRels.add(relPath);
        const fullPath = path.join(home, relPath);
        const stamp = statFileStamp(fullPath);
        const prev = getIndexedByRel.get(relPath) as { rel_path: string; mtime_ns: string; size: number; card_id: string } | null;
        if (stamp) {
          if (!prev || prev.mtime_ns !== stamp.mtimeNs || prev.size !== stamp.size) {
            dirty.push({ fullPath, relPath, mtimeNs: stamp.mtimeNs, size: stamp.size, prevCardId: prev?.card_id });
          }
        } else if (prev) {
          deleted.push({ relPath, cardId: prev.card_id });
        }
      }

      // 2. Scan ONLY directories whose mtimeNs changed
      for (const d of dirtyDirs) {
        if (d === "projects") continue;
        const prefix = `${d}/`;
        const dirIndexed = db
          .query("SELECT rel_path, mtime_ns, size, card_id FROM indexed_files WHERE rel_path LIKE ?")
          .all(`${prefix}%`) as Array<{ rel_path: string; mtime_ns: string; size: number; card_id: string }>;
        const dirIdxMap = new Map(dirIndexed.map((r) => [r.rel_path, r]));
        const seenInDir = new Set<string>();

        for (const fullPath of listMarkdownFilesInDir(path.join(home, d))) {
          const relPath = path.relative(home, fullPath).replace(/\\/g, "/");
          seenInDir.add(relPath);
          if (checkedRels.has(relPath)) continue;
          checkedRels.add(relPath);
          const stamp = statFileStamp(fullPath);
          if (!stamp) continue;
          const prev = dirIdxMap.get(relPath);
          if (!prev || prev.mtime_ns !== stamp.mtimeNs || prev.size !== stamp.size) {
            dirty.push({ fullPath, relPath, mtimeNs: stamp.mtimeNs, size: stamp.size, prevCardId: prev?.card_id });
          }
        }
        for (const [relPath, row] of dirIdxMap.entries()) {
          if (!seenInDir.has(relPath)) {
            deleted.push({ relPath, cardId: row.card_id });
          }
        }
      }

      // 3. Remove cards from deleted project directories
      for (const d of removedDirs) {
        const dirIndexed = db
          .query("SELECT rel_path, card_id FROM indexed_files WHERE rel_path LIKE ?")
          .all(`${d}/%`) as Array<{ rel_path: string; card_id: string }>;
        for (const row of dirIndexed) {
          deleted.push({ relPath: row.rel_path, cardId: row.card_id });
        }
      }
    }

    if (dirty.length === 0 && deleted.length === 0) {
      if (gitChanged || dirtyDirs.size > 0 || removedDirs.size > 0 || !prevDirRaw) {
        writeSyncMeta(db, "git_stamp", currGitStamp);
        writeSyncMeta(db, "dir_stamps", JSON.stringify(currDirs));
      }
      return { addedOrUpdated: 0, deleted: 0 };
    }

    const visCache = new Map<string, Visibility>();
    const parsedDirty: Array<{ card: Card; mtimeNs: string; size: number; prevCardId?: string }> = [];
    for (const d of dirty) {
      const c = parseCardMd(d.fullPath, home, visCache);
      if (c) parsedDirty.push({ card: c, mtimeNs: d.mtimeNs, size: d.size, prevCardId: d.prevCardId });
    }

    const tx = db.transaction(() => {
      for (const del of deleted) {
        deleteCardFromIndex(db, del.cardId);
        db.query("DELETE FROM indexed_files WHERE rel_path = ?").run(del.relPath);
      }

      const upFile = db.query(
        "INSERT OR REPLACE INTO indexed_files (rel_path, mtime_ns, size, card_id) VALUES (?, ?, ?, ?)"
      );
      for (const item of parsedDirty) {
        if (item.prevCardId && item.prevCardId !== item.card.id) {
          deleteCardFromIndex(db, item.prevCardId);
        }
        upsertCard(db, item.card);
        upFile.run(item.card.relPath, item.mtimeNs, item.size, item.card.id);
      }

      // Refresh wikilink edges ONLY if any dirty card actually contains [[wikilinks]]
      const cardsWithLinks = parsedDirty.filter((item) => item.card.links.length > 0);
      if (cardsWithLinks.length > 0) {
        const allCards = db.query("SELECT id, title FROM cards").all() as Array<{ id: string; title: string }>;
        const titleToId = new Map<string, string>();
        for (const r of allCards) {
          titleToId.set(r.title.toLowerCase(), r.id);
          titleToId.set(slugify(r.title), r.id);
        }
        const now = nowSecs();
        const insEdge = db.query(
          "INSERT OR REPLACE INTO edges (src, dst, weight, kind, last_used) VALUES (?, ?, 2.0, 'wikilink', ?)"
        );
        for (const item of cardsWithLinks) {
          const c = item.card;
          db.query("DELETE FROM edges WHERE kind = 'wikilink' AND src = ?").run(c.id);
          for (const link of c.links) {
            const dst = titleToId.get(link.toLowerCase()) || titleToId.get(slugify(link));
            if (dst && dst !== c.id) {
              insEdge.run(c.id, dst, now);
              insEdge.run(dst, c.id, now);
            }
          }
        }
      }

      writeSyncMeta(db, "git_stamp", currGitStamp);
      writeSyncMeta(db, "dir_stamps", JSON.stringify(currDirs));
    });
    tx();
    return { addedOrUpdated: parsedDirty.length, deleted: deleted.length };
  } finally {
    if (ownDb) db.close();
  }
}

export function rebuildIndex(home: string): number {
  const db = openDb(home);
  const files = listMarkdownFiles(home);
  const visCache = new Map<string, Visibility>();
  const cards: Array<{ card: Card; mtimeNs: string; size: number }> = [];
  const titleToId = new Map<string, string>();

  for (const f of files) {
    const c = parseCardMd(f, home, visCache);
    const stamp = statFileStamp(f);
    if (c && stamp) {
      titleToId.set(c.title.toLowerCase(), c.id);
      titleToId.set(slugify(c.title), c.id);
      cards.push({ card: c, mtimeNs: stamp.mtimeNs, size: stamp.size });
    }
  }

  const now = nowSecs();
  const insCard = db.query(
    `INSERT OR REPLACE INTO cards
       (id, title, project, card_type, status, visibility, tags, links, supersedes, updated, applies_to, skill_path, trigger_when, version, last_verified, author, body, rel_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insFts = db.query("INSERT INTO cards_fts (id, title, tags, body, search_aux) VALUES (?, ?, ?, ?, ?)");
  const insEdge = db.query(
    "INSERT OR REPLACE INTO edges (src, dst, weight, kind, last_used) VALUES (?, ?, 2.0, 'wikilink', ?)"
  );
  const insFile = db.query(
    "INSERT OR REPLACE INTO indexed_files (rel_path, mtime_ns, size, card_id) VALUES (?, ?, ?, ?)"
  );

  const currGitStamp = computeGitStamp(home);
  const currDirs = collectDirStamps(home);

  const tx = db.transaction(() => {
    db.exec("DELETE FROM cards; DELETE FROM cards_fts; DELETE FROM indexed_files; DELETE FROM edges WHERE kind = 'wikilink';");
    for (const { card: c, mtimeNs, size } of cards) {
      const tagsStr = [c.tags.join(" "), c.triggerWhen || "", c.skillPath || ""].filter(Boolean).join(" ");
      const linksStr = c.links.join("|");
      const appliesStr = encodeAppliesTo(c.appliesTo);
      const searchAux = buildSearchAux(c.title, tagsStr, c.body);
      insCard.run(
        c.id,
        c.title,
        c.project,
        c.cardType,
        c.status,
        c.visibility,
        tagsStr,
        linksStr,
        c.supersedes,
        c.updated,
        appliesStr,
        c.skillPath,
        c.triggerWhen,
        c.version,
        c.lastVerified,
        c.author,
        c.body,
        c.relPath
      );
      insFts.run(c.id, c.title, tagsStr, c.body, searchAux);
      insFile.run(c.relPath, mtimeNs, size, c.id);
      for (const link of c.links) {
        const dst = titleToId.get(link.toLowerCase()) || titleToId.get(slugify(link));
        if (dst && dst !== c.id) {
          insEdge.run(c.id, dst, now);
          insEdge.run(dst, c.id, now);
        }
      }
    }
    writeSyncMeta(db, "git_stamp", currGitStamp);
    writeSyncMeta(db, "dir_stamps", JSON.stringify(currDirs));
  });
  tx();
  try {
    db.exec("VACUUM;");
  } catch {}
  db.close();
  return cards.length;
}

interface QuerySpec {
  ftsQuery: string;
  terms: string[];
  rawTerms: string[];
}

function buildQuerySpec(q: string): QuerySpec {
  const normalized = q
    .normalize("NFC")
    .toLowerCase()
    .replace(/([a-z0-9])\+\+/g, "$1pp")
    .replace(/([a-z0-9])#/g, "$1sharp");

  const rawParts = normalized.split(/[^\p{L}\p{M}\p{N}_]+/u).filter(Boolean);
  const expanded: Array<{ term: string; isCjk: boolean }> = [];

  for (const part of rawParts) {
    if (HAS_CJK_RE.test(part)) {
      const cjkBigrams = extractCjkTokens(part, false);
      for (const tok of cjkBigrams) {
        expanded.push({ term: tok, isCjk: true });
      }
      // Also keep any non-CJK segments if mixed (e.g. "API接口")
      const nonCjk = part.replace(CJK_RUN_RE, " ").trim().split(/\s+/).filter(Boolean);
      for (const seg of nonCjk) {
        if (seg.length >= 2) expanded.push({ term: seg, isCjk: false });
      }
    } else {
      expanded.push({ term: part, isCjk: false });
    }
  }

  // Deduplicate while preserving order
  const unique: Array<{ term: string; isCjk: boolean }> = [];
  const seen = new Set<string>();
  for (const item of expanded) {
    if (!seen.has(item.term)) {
      seen.add(item.term);
      unique.push(item);
    }
  }

  // Filter stop words and 1-char Latin noise (only when meaningful tokens remain)
  const nonStop = unique.filter((t) => t.isCjk || (t.term.length >= 2 && !STOP_WORDS.has(t.term)));
  const finalTokens = nonStop.length > 0 ? nonStop : unique.filter((t) => t.isCjk || t.term.length >= 2);
  const usable = finalTokens.length > 0 ? finalTokens : unique;

  if (usable.length === 0) return { ftsQuery: "", terms: [], rawTerms: [] };

  const ftsClauses = usable.map((t) => {
    const safe = t.term.replace(/"/g, "");
    return t.isCjk ? `"${safe}"` : `"${safe}"*`;
  });

  return {
    ftsQuery: ftsClauses.join(" OR "),
    terms: usable.map((t) => t.term),
    rawTerms: rawParts,
  };
}

function trimChars(s: string, maxChars: number): string {
  const compact = s.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return compact.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function extractFallbackSnippet(body: string, terms: string[], maxChars = 220): string {
  const compact = body.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  const lower = compact.toLowerCase();
  for (const t of terms) {
    const pos = lower.indexOf(t);
    if (pos !== -1) {
      const start = Math.max(0, pos - 40);
      const end = Math.min(compact.length, start + maxChars - 2);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < compact.length ? "…" : "";
      return prefix + compact.slice(start, end).trim() + suffix;
    }
  }
  return trimChars(compact, maxChars);
}

interface ProjectMeta {
  visibility: "public" | "private";
  status: string;
}

function loadProjectMeta(db: Database): Map<string, ProjectMeta> {
  const map = new Map<string, ProjectMeta>();
  // ONLY trust real PROJECT.md files as authoritative project profiles (fail-closed if multiple exist)
  const rows = db
    .query("SELECT project, visibility, status FROM cards WHERE card_type = 'profile' AND rel_path LIKE 'projects/%/PROJECT.md'")
    .all() as Array<{ project: string; visibility: string; status: string }>;
  for (const r of rows) {
    const prev = map.get(r.project);
    const vis: "public" | "private" = r.visibility === "public" ? "public" : "private";
    map.set(r.project, {
      visibility: prev?.visibility === "private" || vis === "private" ? "private" : "public",
      status: r.status || "active",
    });
  }
  return map;
}

function effectiveVisibility(
  r: { visibility: string; project: string; card_type: string; applies_to: string },
  projectMeta: Map<string, ProjectMeta>
): "public" | "private" {
  // 1. Fail-closed on card's own visibility
  if (r.visibility !== "public") return "private";

  // 2. Always enforce parent project's current visibility at query time
  if (r.project !== "skills" && r.project !== "global") {
    const pMeta = projectMeta.get(r.project);
    if (pMeta && pMeta.visibility !== "public") return "private";
  }

  // 3. Skill cards targeting exclusively private project(s) are effectively private
  if (r.card_type === "skill") {
    const applies = decodeAppliesTo(r.applies_to);
    if (applies.length > 0 && !applies.includes("*")) {
      const allPrivate = applies.every((p) => {
        const pMeta = projectMeta.get(p);
        return pMeta && pMeta.visibility !== "public";
      });
      if (allPrivate) return "private";
    }
  }

  return "public";
}

function effectiveStatus(
  r: { status: string; project: string; card_type: string },
  projectMeta: Map<string, ProjectMeta>
): string {
  if (r.status !== "active") return r.status;
  if (r.project !== "skills" && r.project !== "global") {
    const pMeta = projectMeta.get(r.project);
    if (pMeta && pMeta.status !== "active") return pMeta.status;
  }
  return "active";
}

function decorateHit(
  r: any,
  score: number,
  via: SearchHit["via"],
  snippet: string,
  effVis: "public" | "private",
  effStat: string
): SearchHit {
  const hit: SearchHit = {
    id: r.id,
    title: r.title,
    project: r.project,
    cardType: r.card_type,
    status: effStat,
    visibility: effVis,
    score,
    via,
    snippet,
    relPath: r.rel_path,
  };
  if (r.skill_path) hit.skillPath = r.skill_path;
  if (r.trigger_when) hit.triggerWhen = r.trigger_when;
  if (r.author) hit.author = r.author;
  if (r.last_verified) {
    hit.lastVerified = r.last_verified;
    const age = daysSinceIso(r.last_verified);
    if (age !== null && age > 90) hit.stale = true;
  }
  return hit;
}

function countMatchedTerms(r: { title: string; tags: string; body: string }, terms: string[]): number {
  if (terms.length === 0) return 0;
  const hay = `${r.title} ${r.tags} ${r.body}`
    .normalize("NFC")
    .toLowerCase()
    .replace(/([a-z0-9])\+\+/g, "$1pp")
    .replace(/([a-z0-9])#/g, "$1sharp");
  let count = 0;
  for (const t of terms) {
    if (hay.includes(t)) count++;
  }
  return count;
}

export function search(
  home: string,
  query: string,
  opts: {
    project?: string;
    limit?: number;
    tokenBudget?: number;
    includeSuperseded?: boolean;
    includePrivate?: boolean;
    db?: Database;
  } = {}
): SearchHit[] {
  const ownDb = !opts.db;
  const db = opts.db || openDb(home);
  try {
    // Fast O(dirs) incremental sync (automatically picks up git pull, file add/delete, and PROJECT.md edits in <1ms)
    try {
      syncIndex(home, db);
    } catch {}

    const qSpec = buildQuerySpec(query);
    if (!qSpec.ftsQuery) return [];

    const limit = Math.max(1, opts.limit ?? 6);
    const tokenBudget = Math.max(1, opts.tokenBudget ?? 400);
    const incInactive = Boolean(opts.includeSuperseded);
    const incPrivate = Boolean(opts.includePrivate);
    const projFilter = opts.project ? slugify(opts.project) : null;

    const projectMeta = loadProjectMeta(db);
    const candidateLimit = Math.max(limit * 6, 30);

    // 1. Spinal Reflex: SQLite FTS5 BM25
    const rawRows = projFilter
      ? (db
          .query(
            `SELECT c.id, c.title, c.project, c.card_type, c.status, c.visibility,
                    c.tags, c.applies_to, c.skill_path, c.trigger_when, c.last_verified, c.author,
                    c.body, c.rel_path,
                    bm25(cards_fts, 0.0, 5.0, 3.0, 1.0, 1.5) AS rank,
                    snippet(cards_fts, 3, '[', ']', '...', 28) AS snip
             FROM cards_fts
             JOIN cards c ON c.id = cards_fts.id
             WHERE cards_fts MATCH ?
               AND (
                 c.project = ?
                 OR (c.card_type = 'skill' AND (c.applies_to LIKE ? OR c.applies_to LIKE '%|*|%'))
               )
               AND (? = 1 OR c.status = 'active')
             ORDER BY rank ASC
             LIMIT ?`
          )
          .all(qSpec.ftsQuery, projFilter, `%|${projFilter}|%`, incInactive ? 1 : 0, candidateLimit) as any[])
      : (db
          .query(
            `SELECT c.id, c.title, c.project, c.card_type, c.status, c.visibility,
                    c.tags, c.applies_to, c.skill_path, c.trigger_when, c.last_verified, c.author,
                    c.body, c.rel_path,
                    bm25(cards_fts, 0.0, 5.0, 3.0, 1.0, 1.5) AS rank,
                    snippet(cards_fts, 3, '[', ']', '...', 28) AS snip
             FROM cards_fts
             JOIN cards c ON c.id = cards_fts.id
             WHERE cards_fts MATCH ?
               AND (? = 1 OR c.status = 'active')
             ORDER BY rank ASC
             LIMIT ?`
          )
          .all(qSpec.ftsQuery, incInactive ? 1 : 0, candidateLimit) as any[]);

    // Apply query-time effective visibility & effective project status + term coverage scoring
    interface ScoredRow {
      row: any;
      effVis: "public" | "private";
      effStat: string;
      bm25Score: number;
      matchedTerms: number;
      rankScore: number;
    }

    const filtered: ScoredRow[] = [];
    for (const r of rawRows) {
      const effVis = effectiveVisibility(r, projectMeta);
      const effStat = effectiveStatus(r, projectMeta);

      if (!incInactive && effStat !== "active") continue;
      if (!projFilter && !incPrivate && effVis !== "public") continue;
      // In project-scoped search, private skills from other projects must not leak via `*`
      if (projFilter && r.project !== projFilter && effVis !== "public") {
        const applies = decodeAppliesTo(r.applies_to);
        if (!applies.includes(projFilter)) continue;
      }

      const bm25Score = Math.max(0, -Number(r.rank));
      const matchedTerms = Math.max(1, countMatchedTerms(r, qSpec.terms));
      const typeBoost = r.card_type === "profile" && r.rel_path.endsWith("/PROJECT.md") ? 1.2 : r.card_type === "skill" ? 0.6 : 0;
      const coverageMult = qSpec.terms.length > 1 ? 1 + 0.75 * (matchedTerms - 1) : 1;
      const rankScore = bm25Score * coverageMult + typeBoost;
      filtered.push({ row: r, effVis, effStat, bm25Score, matchedTerms, rankScore });
    }

    filtered.sort((a, b) => b.rankScore - a.rankScore);

    // Relevance cutoff: drop weak irrelevant tail hits when stronger multi-term or high-BM25 hits exist
    const topBm25 = filtered.length > 0 ? Math.max(...filtered.map((f) => f.bm25Score)) : 0;
    const maxMatched = filtered.length > 0 ? Math.max(...filtered.map((f) => f.matchedTerms)) : 0;
    const relevant = filtered.filter((f, idx) => {
      if (idx === 0) return true;
      if (qSpec.terms.length >= 2 && maxMatched >= 2 && f.matchedTerms < maxMatched && topBm25 > 0 && f.bm25Score < topBm25 * 0.25) {
        return false;
      }
      if (topBm25 > 0.5 && f.bm25Score < topBm25 * 0.12 && f.matchedTerms <= 1) {
        return false;
      }
      return true;
    });

    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    for (const item of relevant) {
      if (seen.has(item.row.id)) continue;
      seen.add(item.row.id);
      const rawSnip = item.row.snip && item.row.snip.includes("[") ? item.row.snip : extractFallbackSnippet(item.row.body || "", qSpec.terms);
      hits.push(decorateHit(item.row, item.bm25Score, "reflex-fts5", rawSnip, item.effVis, item.effStat));
      if (hits.length >= limit * 2) break;
    }

    // 2. Hebbian / Wikilink 1-hop spreading activation (strictly enforces effective visibility & status!)
    const seeds = hits.slice(0, 3).map((h) => h.id);
    if (seeds.length > 0 && hits.length < limit) {
      const edgeQ = db.query(
        `SELECT c.id, c.title, c.project, c.card_type, c.status, c.visibility,
                c.applies_to, c.skill_path, c.trigger_when, c.last_verified, c.author,
                e.weight, e.kind, c.body, c.rel_path
         FROM edges e
         JOIN cards c ON c.id = e.dst
         WHERE e.src = ?
           AND (? = 1 OR c.status = 'active')
         ORDER BY e.weight DESC
         LIMIT 6`
      );
      for (const seed of seeds) {
        const erows = edgeQ.all(seed, incInactive ? 1 : 0) as any[];
        for (const r of erows) {
          if (seen.has(r.id)) continue;
          const effVis = effectiveVisibility(r, projectMeta);
          const effStat = effectiveStatus(r, projectMeta);
          if (!incInactive && effStat !== "active") continue;
          if (!incPrivate && effVis !== "public" && r.project !== (projFilter || "")) continue;
          seen.add(r.id);
          hits.push(
            decorateHit(
              r,
              Number(r.weight),
              r.kind === "wikilink" ? "wikilink" : "hebbian-link",
              trimChars(r.body || "", 160),
              effVis,
              effStat
            )
          );
        }
      }
    }

    // 3. Strengthen Hebbian co-access edges (best-effort; never fail a search if DB is write-locked)
    if (seeds.length >= 2) {
      try {
        const now = nowSecs();
        const upEdge = db.query(
          `INSERT INTO edges (src, dst, weight, kind, last_used) VALUES (?, ?, 1.0, 'hebbian', ?)
           ON CONFLICT(src, dst) DO UPDATE SET weight = MIN(weight + 0.5, 20.0), last_used = ?`
        );
        for (let i = 0; i < seeds.length; i++) {
          for (let j = i + 1; j < seeds.length; j++) {
            upEdge.run(seeds[i], seeds[j], now, now);
            upEdge.run(seeds[j], seeds[i], now, now);
          }
        }
      } catch {}
    }

    // 4. Strict token-budgeted ATP payload trimming (measured against actual JSON output size)
    const maxChars = tokenBudget * 4;
    const budgeted: SearchHit[] = [];
    for (const h of hits.slice(0, limit)) {
      const candidate: SearchHit = { ...h, snippet: trimChars(h.snippet, 220) };
      const nextList = [...budgeted, candidate];
      const serializedLen = JSON.stringify(nextList, null, 2).length;
      if (serializedLen <= maxChars) {
        budgeted.push(candidate);
        continue;
      }

      // Try trimming the snippet to fit inside remaining budget
      const excess = serializedLen - maxChars;
      const targetSnipLen = candidate.snippet.length - excess - 4;
      if (targetSnipLen >= 24) {
        candidate.snippet = trimChars(candidate.snippet, targetSnipLen);
        if (JSON.stringify([...budgeted, candidate], null, 2).length <= maxChars) {
          budgeted.push(candidate);
          continue;
        }
      }

      // If this is the very first hit and budget is small, include it with minimal snippet
      if (budgeted.length === 0) {
        candidate.snippet = trimChars(candidate.snippet, Math.max(0, targetSnipLen));
        budgeted.push(candidate);
      }
      break;
    }
    return budgeted;
  } finally {
    if (ownDb) db.close();
  }
}

export function readCardById(home: string, id: string, existingDb?: Database): Card | null {
  const ownDb = !existingDb;
  const db = existingDb || openDb(home);
  try {
    try {
      syncIndex(home, db);
    } catch {}
    const row = db.query("SELECT rel_path FROM cards WHERE id = ? LIMIT 1").get(id) as { rel_path: string } | null;
    if (!row) return null;
    return parseCardMd(path.join(home, row.rel_path), home);
  } finally {
    if (ownDb) db.close();
  }
}

export function getStats(
  home: string,
  optsOrDb: Database | { db?: Database; includePrivate?: boolean } = {}
): VaultStats {
  const isDb = optsOrDb instanceof Database;
  const existingDb = isDb ? optsOrDb : optsOrDb.db;
  const includePrivate = isDb ? false : Boolean(optsOrDb.includePrivate);
  const ownDb = !existingDb;
  const db = existingDb || openDb(home);
  try {
    try {
      syncIndex(home, db);
    } catch {}
    const projectMeta = loadProjectMeta(db);
    const allCards = db
      .query("SELECT project, card_type, status, visibility, applies_to, rel_path FROM cards")
      .all() as Array<{
      project: string;
      card_type: string;
      status: string;
      visibility: string;
      applies_to: string;
      rel_path: string;
    }>;

    let totalCards = 0;
    let activeCards = 0;
    let supersededCards = 0;
    let profiles = 0;
    let privateProfiles = 0;
    let skills = 0;
    const projCounts = new Map<string, { count: number; visibility: "public" | "private" }>();

    for (const r of allCards) {
      totalCards++;
      const effVis = effectiveVisibility(r, projectMeta);
      const effStat = effectiveStatus(r, projectMeta);
      if (effStat === "active") activeCards++;
      if (r.status === "superseded") supersededCards++;
      const isProfileFile = r.rel_path.endsWith("/PROJECT.md");
      if (isProfileFile) {
        profiles++;
        if (effVis === "private") privateProfiles++;
      } else if (r.card_type === "skill" && effStat === "active") {
        skills++;
      }
      if (effStat === "active" && !isProfileFile) {
        const cur = projCounts.get(r.project) || { count: 0, visibility: "public" as const };
        cur.count++;
        if (effVis === "private") cur.visibility = "private";
        projCounts.set(r.project, cur);
      }
    }

    const hebbianEdges = (db.query("SELECT COUNT(*) AS n FROM edges").get() as any)?.n || 0;
    // Hide private project names from default status unless includePrivate=true!
    const projects = [...projCounts.entries()]
      .filter(([, info]) => includePrivate || info.visibility === "public")
      .map(([project, info]) => ({ project, count: info.count, visibility: info.visibility }))
      .sort((a, b) => b.count - a.count);

    const dbPath = path.join(home, ".index", "memtree.sqlite3");
    const indexBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    const markdownBytes =
      (db.query("SELECT COALESCE(SUM(size), 0) AS total FROM indexed_files").get() as any)?.total || 0;

    return {
      totalCards,
      activeCards,
      supersededCards,
      profiles,
      privateProfiles,
      skills,
      hebbianEdges,
      projects,
      indexBytes,
      markdownBytes,
    };
  } finally {
    if (ownDb) db.close();
  }
}
