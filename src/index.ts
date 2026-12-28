import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { Card, daysSinceIso, listMarkdownFiles, nowSecs, parseCardMd, slugify } from "./vault";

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
      body TEXT NOT NULL,
      rel_path TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cards_project_status ON cards(project, status, visibility);
    CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
      id UNINDEXED,
      title,
      tags,
      body,
      tokenize='porter unicode61'
    );
    CREATE TABLE IF NOT EXISTS edges (
      src TEXT NOT NULL,
      dst TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      kind TEXT NOT NULL DEFAULT 'hebbian',
      last_used INTEGER NOT NULL,
      PRIMARY KEY (src, dst)
    );
    CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src, weight DESC);
  `);

  ensureColumn(db, "cards", "visibility", "TEXT NOT NULL DEFAULT 'public'");
  ensureColumn(db, "cards", "applies_to", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "cards", "skill_path", "TEXT");
  ensureColumn(db, "cards", "trigger_when", "TEXT");
  ensureColumn(db, "cards", "version", "TEXT");
  ensureColumn(db, "cards", "last_verified", "TEXT");

  return db;
}

function encodeAppliesTo(arr: string[]): string {
  if (!arr.length) return "";
  return `|${arr.join("|")}|`;
}

export function upsertCard(db: Database, c: Card): void {
  const tagsStr = [c.tags.join(" "), c.triggerWhen || "", c.skillPath || ""].filter(Boolean).join(" ");
  const linksStr = c.links.join("|");
  const appliesStr = encodeAppliesTo(c.appliesTo);
  db.query(
    `INSERT OR REPLACE INTO cards
       (id, title, project, card_type, status, visibility, tags, links, supersedes, updated, applies_to, skill_path, trigger_when, version, last_verified, body, rel_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
    c.body,
    c.relPath
  );
  db.query("DELETE FROM cards_fts WHERE id = ?").run(c.id);
  db.query("INSERT INTO cards_fts (id, title, tags, body) VALUES (?, ?, ?, ?)").run(c.id, c.title, tagsStr, c.body);
}

export function rebuildIndex(home: string): number {
  const db = openDb(home);
  const files = listMarkdownFiles(home);
  const cards: Card[] = [];
  const titleToId = new Map<string, string>();

  for (const f of files) {
    const c = parseCardMd(f, home);
    if (c) {
      titleToId.set(c.title.toLowerCase(), c.id);
      titleToId.set(slugify(c.title), c.id);
      cards.push(c);
    }
  }

  const now = nowSecs();
  const insCard = db.query(
    `INSERT OR REPLACE INTO cards
       (id, title, project, card_type, status, visibility, tags, links, supersedes, updated, applies_to, skill_path, trigger_when, version, last_verified, body, rel_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insFts = db.query("INSERT INTO cards_fts (id, title, tags, body) VALUES (?, ?, ?, ?)");
  const insEdge = db.query(
    "INSERT OR REPLACE INTO edges (src, dst, weight, kind, last_used) VALUES (?, ?, 2.0, 'wikilink', ?)"
  );

  const tx = db.transaction(() => {
    db.exec("DELETE FROM cards; DELETE FROM cards_fts; DELETE FROM edges WHERE kind = 'wikilink';");
    for (const c of cards) {
      const tagsStr = [c.tags.join(" "), c.triggerWhen || "", c.skillPath || ""].filter(Boolean).join(" ");
      const linksStr = c.links.join("|");
      const appliesStr = encodeAppliesTo(c.appliesTo);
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
        c.body,
        c.relPath
      );
      insFts.run(c.id, c.title, tagsStr, c.body);
      for (const link of c.links) {
        const dst = titleToId.get(link.toLowerCase()) || titleToId.get(slugify(link));
        if (dst && dst !== c.id) {
          insEdge.run(c.id, dst, now);
          insEdge.run(dst, c.id, now);
        }
      }
    }
  });
  tx();
  try {
    db.exec("VACUUM;");
  } catch {}
  db.close();
  return cards.length;
}

function sanitizeFtsQuery(q: string): string {
  const tokens = q
    .split(/[^a-zA-Z0-9_]+/)
    .filter((t) => t.length >= 2)
    .map((t) => `"${t}"*`);
  return tokens.join(" OR ");
}

function trimChars(s: string, maxChars: number): string {
  const compact = s.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return compact.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function decorateHit(r: any, score: number, via: SearchHit["via"], snippet: string): SearchHit {
  const hit: SearchHit = {
    id: r.id,
    title: r.title,
    project: r.project,
    cardType: r.card_type,
    status: r.status,
    visibility: r.visibility || "public",
    score,
    via,
    snippet,
    relPath: r.rel_path,
  };
  if (r.skill_path) hit.skillPath = r.skill_path;
  if (r.trigger_when) hit.triggerWhen = r.trigger_when;
  if (r.last_verified) {
    hit.lastVerified = r.last_verified;
    const age = daysSinceIso(r.last_verified);
    if (age !== null && age > 90) hit.stale = true;
  }
  return hit;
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
    const ftsQ = sanitizeFtsQuery(query);
    if (!ftsQ) return [];

    const limit = opts.limit ?? 6;
    const tokenBudget = opts.tokenBudget ?? 400;
    const incInactive = opts.includeSuperseded ? 1 : 0;
    const incPrivate = opts.includePrivate ? 1 : 0;
    const projFilter = opts.project ? slugify(opts.project) : null;

    const hits: SearchHit[] = [];
    const seen = new Set<string>();

    // 1. Spinal Reflex: SQLite FTS5 BM25
    // - Unscoped search strictly hides `visibility = 'private'` unless `includePrivate = true`.
    // - Project-scoped search allows the explicitly targeted project's cards + public/mapped skills.
    // - Unified status filtering: `status = 'active'` hides superseded, paused, and archived cards unless incInactive=1.
    const rows = projFilter
      ? (db
          .query(
            `SELECT c.id, c.title, c.project, c.card_type, c.status, c.visibility,
                    c.skill_path, c.trigger_when, c.last_verified,
                    bm25(cards_fts, 0.0, 5.0, 3.0, 1.0) AS rank,
                    snippet(cards_fts, 3, '[', ']', '...', 28) AS snip,
                    c.rel_path
             FROM cards_fts
             JOIN cards c ON c.id = cards_fts.id
             WHERE cards_fts MATCH ?
               AND (
                 c.project = ?
                 OR (c.card_type = 'skill' AND (c.applies_to LIKE ? OR c.applies_to LIKE '%|*|%'))
               )
               AND (? = 1 OR c.status = 'active')
             ORDER BY (CASE WHEN c.card_type = 'profile' THEN -3.0 WHEN c.card_type = 'skill' THEN -1.5 ELSE 0.0 END) + rank ASC
             LIMIT ?`
          )
          .all(ftsQ, projFilter, `%|${projFilter}|%`, incInactive, limit * 2) as any[])
      : (db
          .query(
            `SELECT c.id, c.title, c.project, c.card_type, c.status, c.visibility,
                    c.skill_path, c.trigger_when, c.last_verified,
                    bm25(cards_fts, 0.0, 5.0, 3.0, 1.0) AS rank,
                    snippet(cards_fts, 3, '[', ']', '...', 28) AS snip,
                    c.rel_path
             FROM cards_fts
             JOIN cards c ON c.id = cards_fts.id
             WHERE cards_fts MATCH ?
               AND (? = 1 OR c.status = 'active')
               AND (? = 1 OR c.visibility != 'private')
             ORDER BY (CASE WHEN c.card_type = 'profile' THEN -3.0 WHEN c.card_type = 'skill' THEN -1.5 ELSE 0.0 END) + rank ASC
             LIMIT ?`
          )
          .all(ftsQ, incInactive, incPrivate, limit * 2) as any[]);

    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      hits.push(decorateHit(r, -Number(r.rank), "reflex-fts5", r.snip || ""));
    }

    // 2. Hebbian / Wikilink 1-hop spreading activation (respects visibility isolation!)
    const seeds = hits.slice(0, 3).map((h) => h.id);
    if (seeds.length > 0 && hits.length < limit) {
      const edgeQ = db.query(
        `SELECT c.id, c.title, c.project, c.card_type, c.status, c.visibility,
                c.skill_path, c.trigger_when, c.last_verified,
                e.weight, e.kind, c.body, c.rel_path
         FROM edges e
         JOIN cards c ON c.id = e.dst
         WHERE e.src = ?
           AND (? = 1 OR c.status = 'active')
           AND (? = 1 OR c.visibility != 'private' OR c.project = ?)
         ORDER BY e.weight DESC
         LIMIT 3`
      );
      for (const seed of seeds) {
        const erows = edgeQ.all(seed, incInactive, incPrivate, projFilter || "") as any[];
        for (const r of erows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          hits.push(
            decorateHit(
              r,
              Number(r.weight),
              r.kind === "wikilink" ? "wikilink" : "hebbian-link",
              trimChars(r.body || "", 160)
            )
          );
        }
      }
    }

    // 3. Strengthen Hebbian co-access edges
    if (seeds.length >= 2) {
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
    }

    // 4. Token-budgeted ATP payload trimming
    const maxChars = tokenBudget * 4;
    let usedChars = 0;
    const budgeted: SearchHit[] = [];
    for (const h of hits.slice(0, limit)) {
      h.snippet = trimChars(h.snippet, 220);
      const cost = h.title.length + h.snippet.length + 32;
      if (budgeted.length > 0 && usedChars + cost > maxChars) break;
      usedChars += cost;
      budgeted.push(h);
    }
    return budgeted;
  } finally {
    if (ownDb) db.close();
  }
}

export function readCardById(home: string, id: string): Card | null {
  const db = openDb(home);
  try {
    const row = db.query("SELECT rel_path FROM cards WHERE id = ? LIMIT 1").get(id) as { rel_path: string } | null;
    if (!row) return null;
    return parseCardMd(path.join(home, row.rel_path), home);
  } finally {
    db.close();
  }
}

export function getStats(home: string): VaultStats {
  const db = openDb(home);
  try {
    const totalCards = (db.query("SELECT COUNT(*) AS n FROM cards").get() as any)?.n || 0;
    const activeCards = (db.query("SELECT COUNT(*) AS n FROM cards WHERE status = 'active'").get() as any)?.n || 0;
    const supersededCards =
      (db.query("SELECT COUNT(*) AS n FROM cards WHERE status = 'superseded'").get() as any)?.n || 0;
    const profiles = (db.query("SELECT COUNT(*) AS n FROM cards WHERE card_type = 'profile'").get() as any)?.n || 0;
    const privateProfiles =
      (db.query("SELECT COUNT(*) AS n FROM cards WHERE card_type = 'profile' AND visibility = 'private'").get() as any)
        ?.n || 0;
    const skills =
      (db.query("SELECT COUNT(*) AS n FROM cards WHERE card_type = 'skill' AND status = 'active'").get() as any)?.n ||
      0;
    const hebbianEdges = (db.query("SELECT COUNT(*) AS n FROM edges").get() as any)?.n || 0;
    const projRows = db
      .query(
        `SELECT project, COUNT(*) AS count, MAX(visibility) AS visibility
         FROM cards
         WHERE status = 'active' AND card_type != 'profile'
         GROUP BY project
         ORDER BY count DESC`
      )
      .all() as Array<{ project: string; count: number; visibility: string }>;

    const dbPath = path.join(home, ".index", "memtree.sqlite3");
    const indexBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    let markdownBytes = 0;
    for (const f of listMarkdownFiles(home)) {
      try {
        markdownBytes += fs.statSync(f).size;
      } catch {}
    }
    return {
      totalCards,
      activeCards,
      supersededCards,
      profiles,
      privateProfiles,
      skills,
      hebbianEdges,
      projects: projRows,
      indexBytes,
      markdownBytes,
    };
  } finally {
    db.close();
  }
}
