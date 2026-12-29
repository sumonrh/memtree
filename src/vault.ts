import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type CardStatus = "active" | "paused" | "archived" | "superseded";
export type ProjectStatus = "active" | "paused" | "archived";
export type Visibility = "public" | "private";

export interface Card {
  id: string;
  title: string;
  project: string;
  cardType: string;
  status: CardStatus;
  visibility: Visibility;
  tags: string[];
  links: string[];
  supersedes: string | null;
  updated: number;
  appliesTo: string[];
  skillPath: string | null;
  triggerWhen: string | null;
  version: string | null;
  lastVerified: string | null;
  author: string | null;
  body: string;
  relPath: string;
}

export interface ProjectProfile {
  project: string;
  purpose: string;
  status: ProjectStatus;
  visibility: Visibility;
  milestone: string;
  repoName: string; // Portable folder name (machine-specific paths live in .index/local_paths.json)
  repoRemote: string; // Normalized Git origin remote URL (e.g. github.com/owner/repo) for unique cross-machine identity
  stack: string[];
  tools: string[];
  entryPoints: string[];
  buildCmd: string;
  testCmd: string;
  constraints: string[];
  nextStep: string;
  lastVerified: string;
  lastCommit: string;
  skills: string[]; // Canonical skill slugs/titles referencing skills/*.md (single source of truth)
  notes: string;
  extraSections: string[]; // Hand-written Markdown ## sections preserved verbatim across updates
}

export interface DetectedLocalSkill {
  name: string;
  path: string;
}

export interface ScanReport {
  project: string;
  repoPath: string;
  detectedStack: string[];
  detectedTools: string[];
  detectedEntryPoints: string[];
  detectedBuildCmd: string;
  detectedTestCmd: string;
  detectedSkills: DetectedLocalSkill[];
  gitHead: string;
  gitRemote: string;
  profileExists: boolean;
  profileCreated: boolean;
  profileApplied: boolean;
  drift: string[];
}

export interface InboxEntry {
  ts: number;
  project: string;
  text: string;
  author?: string | null;
}

export function validateVisibility(val: unknown): Visibility {
  if (val === "public" || val === "private") return val;
  throw new Error(`Invalid visibility: ${JSON.stringify(val)}. Must be "public" or "private".`);
}

export function validateProjectStatus(val: unknown): ProjectStatus {
  if (val === "active" || val === "paused" || val === "archived") return val;
  throw new Error(`Invalid project status: ${JSON.stringify(val)}. Must be "active", "paused", or "archived".`);
}

export function validateCardStatus(val: unknown): CardStatus {
  if (val === "active" || val === "paused" || val === "archived" || val === "superseded") return val;
  throw new Error(
    `Invalid card status: ${JSON.stringify(val)}. Must be "active", "paused", "archived", or "superseded".`
  );
}

/**
 * Parse visibility from Markdown frontmatter fail-closed:
 * - Missing / empty -> null (caller inherits or defaults)
 * - "public" -> "public"
 * - Anything else (including "private", "Private", typos) -> "private"
 */
export function parseVisibilityFailClosed(raw: string): Visibility | null {
  const vv = parseScalarVal(raw);
  if (!vv) return null;
  return vv === "public" ? "public" : "private";
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "Anthropic/OpenAI API key", re: /\bsk-(?:ant-api\d*-|proj-)[A-Za-z0-9_-]{20,}\b|\bsk-[A-Za-z0-9]{32,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Stripe live key", re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/ },
  { name: "Database URL with credentials", re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]+@[^\s/]+/i },
];

export function detectSecrets(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(text)) hits.push(p.name);
  }
  return hits;
}

export function assertNoSecrets(texts: Array<string | null | undefined>, allowSecrets = false): void {
  if (allowSecrets) return;
  const found = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    for (const hit of detectSecrets(t)) found.add(hit);
  }
  if (found.size > 0) {
    throw new Error(
      `Refused to save potential secret(s) into plain-text Markdown vault: ${[...found].join(", ")}. Redact the secret or pass --allow-secrets / allow_secrets=true to override.`
    );
  }
}

export function normalizeGitRemote(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  // Handle SCP-style SSH: git@github.com:org/repo.git
  const scp = trimmed.match(/^(?:[^@\s]+@)?([a-zA-Z0-9.-]+):(.+)$/);
  if (scp && !trimmed.includes("://")) {
    const host = scp[1].toLowerCase();
    const repoPath = scp[2].replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
    return `${host}/${repoPath}`;
  }
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    const repoPath = u.pathname.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
    return host && repoPath ? `${host}/${repoPath}` : "";
  } catch {
    return trimmed.replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
  }
}

export function getGitRemoteUrl(repoDir: string): string {
  try {
    const res = spawnSync("git", ["-C", repoDir, "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (res.status === 0 && res.stdout) {
      return normalizeGitRemote(res.stdout);
    }
  } catch {}
  return "";
}

export function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function daysSinceIso(isoDate: string | null | undefined): number | null {
  if (!isoDate) return null;
  const t = Date.parse(isoDate);
  if (!Number.isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 86_400_000);
}

export function defaultHome(): string {
  const envHome = process.env.MEMTREE_HOME?.trim();
  if (envHome) return envHome;
  return path.join(os.homedir(), ".memtree");
}

export function slugify(input: string): string {
  const normalized = input
    .normalize("NFC")
    .toLowerCase()
    .replace(/([a-z0-9])\+\+/g, "$1pp")
    .replace(/([a-z0-9])#/g, "$1sharp");
  const cleaned = normalized
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return cleaned || "note";
}

export function randomHexId(bytes = 6): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export function hashId(input: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = Buffer.from(input, "utf8");
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]);
    h = (h * prime) & mask;
  }
  return (h & 0xffffffffffffn).toString(16).padStart(12, "0");
}

export function extractWikilinks(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /\[\[([^\[\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const target = m[1].split("|")[0].trim();
    const key = target.toLowerCase();
    if (target && !seen.has(key)) {
      seen.add(key);
      out.push(target);
    }
  }
  return out;
}

/**
 * Robust YAML 1.2 / JSON list encoder & parser.
 * Encodes lists as JSON arrays (valid YAML 1.2) so commas, pipes, and colons inside items never break parsing.
 * Backwards-compatible with legacy unquoted `[a, b]` lists.
 */
export function encodeJsonList(items: string[]): string {
  return JSON.stringify(items);
}

export function encodeJsonScalar(val: string): string {
  return JSON.stringify(val.replace(/\r?\n/g, " "));
}

export function parseScalarVal(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return trimmed;
}

export function parseListVal(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]") return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
    } catch {}
  }
  return trimmed
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

export function escapeMdCell(s: string): string {
  return s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function initVault(home: string): void {
  for (const sub of ["projects", "skills", "inbox", ".index"]) {
    fs.mkdirSync(path.join(home, sub), { recursive: true });
  }
  const gitignore = path.join(home, ".gitignore");
  if (!fs.existsSync(gitignore)) {
    fs.writeFileSync(gitignore, ".index/\ninbox/queue.jsonl\ninbox/*.tmp\n.env\n.env.*\n", "utf8");
  }
  const userMd = path.join(home, "USER.md");
  if (!fs.existsSync(userMd)) {
    fs.writeFileSync(
      userMd,
      "# User Profile (Trunk)\n\n- Preferences: Lightweight, fast, Git-syncable tools.\n- Shared by: Antigravity, OpenCode, Claude Code, Codex\n",
      "utf8"
    );
  }
  const memMd = path.join(home, "MEMORY.md");
  if (!fs.existsSync(memMd)) {
    fs.writeFileSync(
      memMd,
      "# MemTree Index (Trunk)\n\nRun `memtree dream` to refresh project summaries.\n",
      "utf8"
    );
  }
}

// ============================================================
// Machine-Local Repo Path Map & Drift Cache (gitignored under .index/)
// ============================================================

function localPathsFile(home: string): string {
  return path.join(home, ".index", "local_paths.json");
}

function driftCacheFile(home: string): string {
  return path.join(home, ".index", "drift.json");
}

export function loadLocalPaths(home: string): Record<string, string> {
  const p = localPathsFile(home);
  if (!fs.existsSync(p)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export function setLocalRepoPath(home: string, project: string, repoPath: string): void {
  const idxDir = path.join(home, ".index");
  fs.mkdirSync(idxDir, { recursive: true });
  const map = loadLocalPaths(home);
  map[slugify(project)] = path.resolve(repoPath);
  fs.writeFileSync(localPathsFile(home), JSON.stringify(map, null, 2) + "\n", "utf8");
}

export function getLocalRepoPath(home: string, project: string): string | null {
  const slug = slugify(project);
  const map = loadLocalPaths(home);
  return map[slug] || null;
}

export function loadDriftCache(home: string): Record<string, { checkedAt: string; alerts: string[] }> {
  const p = driftCacheFile(home);
  if (!fs.existsSync(p)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export function saveProjectDrift(home: string, project: string, alerts: string[]): void {
  const idxDir = path.join(home, ".index");
  fs.mkdirSync(idxDir, { recursive: true });
  const cache = loadDriftCache(home);
  const slug = slugify(project);
  if (alerts.length === 0) {
    delete cache[slug];
  } else {
    cache[slug] = { checkedAt: todayIso(), alerts };
  }
  fs.writeFileSync(driftCacheFile(home), JSON.stringify(cache, null, 2) + "\n", "utf8");
}

// ============================================================
// Card Formatting & Parsing
// ============================================================

export function formatCardMd(card: Card): string {
  const lines = [
    "---",
    `id: ${card.id}`,
    `title: ${encodeJsonScalar(card.title)}`,
    `project: ${card.project}`,
    `type: ${card.cardType}`,
    `status: ${card.status}`,
    `visibility: ${card.visibility}`,
    `tags: ${encodeJsonList(card.tags)}`,
  ];
  if (card.appliesTo.length > 0) lines.push(`applies_to: ${encodeJsonList(card.appliesTo)}`);
  if (card.skillPath) lines.push(`path: ${encodeJsonScalar(card.skillPath)}`);
  if (card.triggerWhen) lines.push(`trigger: ${encodeJsonScalar(card.triggerWhen)}`);
  if (card.version) lines.push(`version: ${encodeJsonScalar(card.version)}`);
  if (card.lastVerified) lines.push(`last_verified: ${card.lastVerified}`);
  if (card.author) lines.push(`author: ${encodeJsonScalar(card.author)}`);
  if (card.supersedes) lines.push(`supersedes: ${card.supersedes}`);
  lines.push(`updated: ${card.updated}`);
  lines.push("---", "");
  const body = card.body.endsWith("\n") ? card.body : card.body + "\n";
  return lines.join("\n") + body;
}

function inferProject(relPath: string): string {
  const parts = relPath.split("/");
  if (parts.length >= 2 && parts[0] === "projects") return parts[1];
  if (parts[0] === "skills") return "skills";
  return "global";
}

export function getProjectVisibility(home: string, project: string): Visibility {
  const prof = parseProjectProfile(home, project);
  return prof?.visibility || "public";
}

export function isSkillEffectivelyPrivate(home: string, card: Pick<Card, "visibility" | "project" | "cardType" | "appliesTo">): boolean {
  if (card.visibility !== "public") return true;
  if (card.project !== "skills" && card.project !== "global" && getProjectVisibility(home, card.project) !== "public") {
    return true;
  }
  if (card.cardType === "skill" && card.appliesTo.length > 0 && !card.appliesTo.includes("*")) {
    return card.appliesTo.every((p) => getProjectVisibility(home, p) !== "public");
  }
  return false;
}

export function parseCardMd(fullPath: string, home: string): Card | null {
  let raw: string;
  try {
    raw = fs.readFileSync(fullPath, "utf8");
  } catch {
    return null;
  }
  const relPath = path.relative(home, fullPath).replace(/\\/g, "/");
  let id = "";
  let title = "";
  let project = inferProject(relPath);
  let cardType = path.basename(fullPath) === "PROJECT.md" ? "profile" : "note";
  let status: CardStatus = "active";
  let visibility: Visibility | null = null;
  let tags: string[] = [];
  let appliesTo: string[] = [];
  let skillPath: string | null = null;
  let triggerWhen: string | null = null;
  let version: string | null = null;
  let lastVerified: string | null = null;
  let author: string | null = null;
  let supersedes: string | null = null;
  let updated = 0;
  let body = raw;

  if (raw.startsWith("---\n") || raw.startsWith("---\r\n")) {
    const start = raw.indexOf("\n") + 1;
    const endIdx = raw.indexOf("\n---", start);
    if (endIdx !== -1) {
      const fm = raw.slice(start, endIdx);
      body = raw.slice(endIdx + 4).replace(/^[\r\n]+/, "");
      for (const line of fm.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const k = line.slice(0, colon).trim();
        const v = line.slice(colon + 1).trim();
        if (k === "id") id = parseScalarVal(v);
        else if (k === "title") title = parseScalarVal(v);
        else if (k === "project") project = parseScalarVal(v);
        else if (k === "type") cardType = parseScalarVal(v);
        else if (k === "status") {
          const sv = parseScalarVal(v);
          if (sv === "active" || sv === "paused" || sv === "archived" || sv === "superseded") status = sv;
        } else if (k === "visibility") {
          visibility = parseVisibilityFailClosed(v);
        } else if (k === "supersedes" && v) supersedes = parseScalarVal(v);
        else if (k === "updated") updated = Number.parseInt(v, 10) || 0;
        else if (k === "tags") tags = parseListVal(v);
        else if (k === "applies_to") appliesTo = parseListVal(v).map((p) => (p === "*" ? "*" : slugify(p)));
        else if (k === "path" && v) skillPath = parseScalarVal(v);
        else if (k === "trigger" && v) triggerWhen = parseScalarVal(v);
        else if (k === "version" && v) version = parseScalarVal(v);
        else if (k === "last_verified" && v) lastVerified = parseScalarVal(v);
        else if (k === "author" && v) author = parseScalarVal(v);
        else if (k === "purpose" && !title && cardType === "profile") title = `${project} — ${parseScalarVal(v)}`;
        else if (k === "stack" && cardType === "profile") tags.push(...parseListVal(v));
        else if (k === "tools" && cardType === "profile") tags.push(...parseListVal(v));
      }
      if (cardType === "profile") {
        body = `${fm}\n\n${body}`;
      }
    }
  }

  const projSlug = slugify(project);
  if (!visibility) {
    // Inherit private visibility from project's PROJECT.md when not explicitly set on the card
    visibility = cardType === "profile" ? "public" : getProjectVisibility(home, projSlug);
  } else if (cardType !== "profile" && projSlug !== "skills" && projSlug !== "global") {
    // Project-level privacy always dominates card-level visibility (fail-closed)
    if (getProjectVisibility(home, projSlug) !== "public") {
      visibility = "private";
    }
  }
  if (cardType === "skill" && isSkillEffectivelyPrivate(home, { visibility, project: projSlug, cardType, appliesTo })) {
    visibility = "private";
  }

  if (!title) title = cardType === "profile" ? `${projSlug} Project Profile` : path.basename(fullPath, ".md");
  if (!id) id = cardType === "profile" ? `${projSlug}_profile` : `${projSlug}_${hashId(relPath)}`;

  return {
    id,
    title,
    project: projSlug,
    cardType,
    status,
    visibility,
    tags: [...new Set(tags)],
    links: extractWikilinks(body),
    supersedes,
    updated,
    appliesTo,
    skillPath,
    triggerWhen,
    version,
    lastVerified,
    author,
    body,
    relPath,
  };
}

// ============================================================
// Pinned Structured Project Profile (`projects/<slug>/PROJECT.md`)
// ============================================================

export function formatProjectProfileMd(p: ProjectProfile): string {
  const lines = [
    "---",
    `id: ${p.project}_profile`,
    `project: ${p.project}`,
    `type: profile`,
    `status: ${p.status}`,
    `visibility: ${p.visibility}`,
    `purpose: ${encodeJsonScalar(p.purpose)}`,
    `milestone: ${encodeJsonScalar(p.milestone)}`,
    `repo_name: ${encodeJsonScalar(p.repoName)}`,
  ];
  if (p.repoRemote) {
    lines.push(`repo_remote: ${encodeJsonScalar(p.repoRemote)}`);
  }
  lines.push(
    `stack: ${encodeJsonList(p.stack)}`,
    `tools: ${encodeJsonList(p.tools)}`,
    `entry_points: ${encodeJsonList(p.entryPoints)}`,
    `build_cmd: ${encodeJsonScalar(p.buildCmd)}`,
    `test_cmd: ${encodeJsonScalar(p.testCmd)}`,
    `constraints: ${encodeJsonList(p.constraints)}`,
    `skills: ${encodeJsonList(p.skills)}`,
    `next_step: ${encodeJsonScalar(p.nextStep)}`,
    `last_verified: ${p.lastVerified}`,
    `last_commit: ${encodeJsonScalar(p.lastCommit)}`,
    `updated: ${nowSecs()}`,
    "---",
    "",
    `# ${p.project}`,
    "",
    `- **Purpose:** ${p.purpose || "(unset)"}`,
    `- **Status / Milestone:** ${p.status}${p.visibility === "private" ? " [private]" : ""}${p.milestone ? ` — ${p.milestone}` : ""}`,
    `- **Repo Folder:** ${p.repoName || "(unset)"}${p.repoRemote ? ` (\`${p.repoRemote}\`)` : ""}`,
    `- **Stack:** ${p.stack.length ? p.stack.join(", ") : "(unset)"}`,
    `- **Canonical Tools:** ${p.tools.length ? p.tools.join(", ") : "(unset)"}`,
    `- **Entry Points:** ${p.entryPoints.length ? p.entryPoints.join(", ") : "(unset)"}`,
    `- **Build / Test:** \`${p.buildCmd || "n/a"}\` | \`${p.testCmd || "n/a"}\``,
    `- **Next Step:** ${p.nextStep || "(unset)"}`,
    `- **Last Verified:** ${p.lastVerified || "(never)"}${p.lastCommit ? ` (git: \`${p.lastCommit}\`)` : ""}`
  );

  if (p.constraints.length > 0) {
    lines.push("", "## Hard Constraints");
    for (const c of p.constraints) lines.push(`- ${c}`);
  }

  if (p.skills.length > 0) {
    lines.push("", "## Referenced Skills", `- ${p.skills.map((s) => `[[${s}]]`).join(", ")}`);
  }

  if (p.notes.trim()) {
    lines.push("", "## Notes", p.notes.trim());
  }

  for (const sec of p.extraSections || []) {
    const trimmed = sec.trim();
    if (trimmed) lines.push("", trimmed);
  }

  return lines.join("\n") + "\n";
}

export function parseProjectProfile(home: string, project: string): ProjectProfile | null {
  const slug = slugify(project);
  const pPath = path.join(home, "projects", slug, "PROJECT.md");
  if (!fs.existsSync(pPath)) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(pPath, "utf8");
  } catch {
    return null;
  }

  const prof: ProjectProfile = {
    project: slug,
    purpose: "",
    status: "active",
    visibility: "public",
    milestone: "",
    repoName: "",
    repoRemote: "",
    stack: [],
    tools: [],
    entryPoints: [],
    buildCmd: "",
    testCmd: "",
    constraints: [],
    nextStep: "",
    lastVerified: "",
    lastCommit: "",
    skills: [],
    notes: "",
    extraSections: [],
  };

  let body = raw;
  let legacyRepoPath = "";
  if (raw.startsWith("---\n") || raw.startsWith("---\r\n")) {
    const start = raw.indexOf("\n") + 1;
    const endIdx = raw.indexOf("\n---", start);
    if (endIdx !== -1) {
      const fm = raw.slice(start, endIdx);
      body = raw.slice(endIdx + 4);
      for (const line of fm.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const k = line.slice(0, colon).trim();
        const v = line.slice(colon + 1).trim();
        if (k === "purpose") prof.purpose = parseScalarVal(v);
        else if (k === "status") {
          const sv = parseScalarVal(v);
          if (sv === "active" || sv === "paused" || sv === "archived") prof.status = sv;
        } else if (k === "visibility") {
          const vv = parseVisibilityFailClosed(v);
          if (vv) prof.visibility = vv;
        } else if (k === "milestone") prof.milestone = parseScalarVal(v);
        else if (k === "repo_name") prof.repoName = parseScalarVal(v);
        else if (k === "repo_remote") prof.repoRemote = normalizeGitRemote(parseScalarVal(v));
        else if (k === "repo_path") legacyRepoPath = parseScalarVal(v);
        else if (k === "stack") prof.stack = parseListVal(v);
        else if (k === "tools") prof.tools = parseListVal(v);
        else if (k === "entry_points") prof.entryPoints = parseListVal(v);
        else if (k === "build_cmd") prof.buildCmd = parseScalarVal(v);
        else if (k === "test_cmd") prof.testCmd = parseScalarVal(v);
        else if (k === "constraints") prof.constraints = parseListVal(v);
        else if (k === "skills") prof.skills = parseListVal(v);
        else if (k === "next_step") prof.nextStep = parseScalarVal(v);
        else if (k === "last_verified") prof.lastVerified = parseScalarVal(v);
        else if (k === "last_commit") prof.lastCommit = parseScalarVal(v);
      }
    }
  }

  // Backwards-compatible migration from v0.2.0 `repo_path` -> portable `repo_name`
  if (!prof.repoName && legacyRepoPath) {
    prof.repoName = path.basename(legacyRepoPath.replace(/[\\/]+$/, ""));
    if (!getLocalRepoPath(home, slug) && fs.existsSync(legacyRepoPath)) {
      setLocalRepoPath(home, slug, legacyRepoPath);
    }
  }

  // Parse body sections, preserving any unknown hand-written ## sections verbatim
  const KNOWN_SECTIONS = new Set(["hard constraints", "referenced skills", "notes"]);
  let section = "";
  let inFence = false;
  let currentExtra: string[] | null = null;
  const noteLines: string[] = [];
  const legacyConstraints: string[] = [];
  const extraSections: string[] = [];

  const flushExtra = () => {
    if (currentExtra) {
      const text = currentExtra.join("\n").trim();
      if (text) extraSections.push(text);
      currentExtra = null;
    }
  };

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
    }
    if (!inFence && trimmed.startsWith("## ")) {
      flushExtra();
      const heading = trimmed.slice(3).trim().toLowerCase();
      section = heading;
      if (!KNOWN_SECTIONS.has(heading)) {
        currentExtra = [line];
      }
      continue;
    }
    if (currentExtra) {
      currentExtra.push(line);
    } else if (section === "hard constraints" && trimmed.startsWith("- ")) {
      legacyConstraints.push(trimmed.slice(2).trim());
    } else if (section === "notes") {
      noteLines.push(line);
    }
  }
  flushExtra();

  if (prof.constraints.length === 0 && legacyConstraints.length > 0) {
    prof.constraints = legacyConstraints;
  }
  prof.notes = noteLines.join("\n").trim();
  prof.extraSections = extraSections;
  return prof;
}

export function upsertProjectProfile(
  home: string,
  project: string,
  patch: Partial<ProjectProfile> & { repoPath?: string; addSkill?: string; allowSecrets?: boolean }
): ProjectProfile {
  initVault(home);
  if (patch.visibility !== undefined) validateVisibility(patch.visibility);
  if (patch.status !== undefined) validateProjectStatus(patch.status);
  assertNoSecrets(
    [
      patch.purpose,
      patch.milestone,
      patch.buildCmd,
      patch.testCmd,
      patch.nextStep,
      patch.notes,
      ...(patch.constraints || []),
      ...(patch.extraSections || []),
    ],
    patch.allowSecrets
  );

  const slug = slugify(project);
  const existingParsed = parseProjectProfile(home, slug);
  const existing: ProjectProfile = existingParsed || {
    project: slug,
    purpose: "",
    status: "active",
    visibility: "public",
    milestone: "",
    repoName: "",
    repoRemote: "",
    stack: [],
    tools: [],
    entryPoints: [],
    buildCmd: "",
    testCmd: "",
    constraints: [],
    nextStep: "",
    lastVerified: todayIso(),
    lastCommit: "",
    skills: [],
    notes: "",
    extraSections: [],
  };

  let repoName = patch.repoName !== undefined ? patch.repoName : existing.repoName;
  let repoRemote = patch.repoRemote !== undefined ? normalizeGitRemote(patch.repoRemote) : existing.repoRemote;
  if (patch.repoPath) {
    setLocalRepoPath(home, slug, patch.repoPath);
    repoName = path.basename(path.resolve(patch.repoPath));
    if (patch.repoRemote === undefined) {
      const detectedRemote = getGitRemoteUrl(patch.repoPath);
      if (detectedRemote) repoRemote = detectedRemote;
    }
  }

  const merged: ProjectProfile = {
    ...existing,
    project: slug,
    purpose: patch.purpose !== undefined ? patch.purpose : existing.purpose,
    status: patch.status !== undefined ? patch.status : existing.status,
    visibility: patch.visibility !== undefined ? patch.visibility : existing.visibility,
    milestone: patch.milestone !== undefined ? patch.milestone : existing.milestone,
    repoName,
    repoRemote,
    stack: patch.stack !== undefined ? patch.stack : existing.stack,
    tools: patch.tools !== undefined ? patch.tools : existing.tools,
    entryPoints: patch.entryPoints !== undefined ? patch.entryPoints : existing.entryPoints,
    buildCmd: patch.buildCmd !== undefined ? patch.buildCmd : existing.buildCmd,
    testCmd: patch.testCmd !== undefined ? patch.testCmd : existing.testCmd,
    constraints: patch.constraints !== undefined ? patch.constraints : existing.constraints,
    nextStep: patch.nextStep !== undefined ? patch.nextStep : existing.nextStep,
    // Preserve existing lastVerified on routine edits; only stamp today on brand-new profiles or explicit updates
    lastVerified: patch.lastVerified !== undefined ? patch.lastVerified : existing.lastVerified,
    lastCommit: patch.lastCommit !== undefined ? patch.lastCommit : existing.lastCommit,
    skills: patch.skills !== undefined ? patch.skills : [...existing.skills],
    notes: patch.notes !== undefined ? patch.notes : existing.notes,
    extraSections: patch.extraSections !== undefined ? patch.extraSections : [...existing.extraSections],
  };

  if (patch.addSkill && !merged.skills.some((s) => s.toLowerCase() === patch.addSkill!.toLowerCase())) {
    merged.skills.push(patch.addSkill);
  }

  const projDir = path.join(home, "projects", slug);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "PROJECT.md"), formatProjectProfileMd(merged), "utf8");
  refreshTrunkMemory(home);
  return merged;
}

export function listAllProfiles(home: string): ProjectProfile[] {
  const projRoot = path.join(home, "projects");
  if (!fs.existsSync(projRoot)) return [];
  const out: ProjectProfile[] = [];
  for (const ent of fs.readdirSync(projRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const p = parseProjectProfile(home, ent.name);
    if (p) out.push(p);
  }
  return out;
}

export function resolveProjectFromCwd(home: string, cwd: string): string | null {
  if (!cwd) return null;
  const absCwd = path.resolve(cwd);
  const normCwd = absCwd.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");

  // 1. Machine-local repo path map (exact or prefix match, longest path wins)
  const localMap = loadLocalPaths(home);
  let bestMatch: { slug: string; len: number } | null = null;
  for (const [slug, repoPath] of Object.entries(localMap)) {
    if (!repoPath) continue;
    const normRepo = path.resolve(repoPath).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
    if (normCwd === normRepo || normCwd.startsWith(normRepo + "/")) {
      if (!bestMatch || normRepo.length > bestMatch.len) {
        bestMatch = { slug, len: normRepo.length };
      }
    }
  }
  if (bestMatch) return bestMatch.slug;

  const profiles = listAllProfiles(home);
  const cwdRemote = fs.existsSync(absCwd) ? getGitRemoteUrl(absCwd) : "";

  // 2. Unique cross-machine identity via normalized Git remote URL
  if (cwdRemote) {
    const remoteMatches = profiles.filter((p) => p.repoRemote && p.repoRemote === cwdRemote);
    if (remoteMatches.length === 1) return remoteMatches[0].project;
    if (remoteMatches.length > 1) return null; // Ambiguous
  }

  // Helper: does this project already belong to a DIFFERENT existing repo on this machine or a different remote?
  const conflictsWithCwd = (prof: ProjectProfile): boolean => {
    if (cwdRemote && prof.repoRemote && prof.repoRemote !== cwdRemote) return true;
    const mapped = localMap[prof.project];
    if (mapped) {
      const normMapped = path.resolve(mapped).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
      if (normMapped !== normCwd && !normCwd.startsWith(normMapped + "/") && fs.existsSync(mapped)) {
        return true;
      }
    }
    return false;
  };

  // 3. Portable `repo_name` match in PROJECT.md (only when unambiguous and conflict-free!)
  const cwdLeaf = path.basename(normCwd);
  const nameMatches = profiles.filter(
    (prof) => prof.repoName && prof.repoName.toLowerCase() === cwdLeaf && !conflictsWithCwd(prof)
  );
  if (nameMatches.length === 1) {
    const cand = nameMatches[0];
    // Never guess a private profile by basename alone when the profile has a known remote that cwd lacks
    if (!(cand.visibility !== "public" && cand.repoRemote && !cwdRemote)) {
      return cand.project;
    }
  }
  if (nameMatches.length > 1) return null; // Ambiguous folder name — refuse to guess

  // 4. Fallback: folder slug matches an existing project branch (only if conflict-free)
  const leafSlug = slugify(cwdLeaf);
  if (fs.existsSync(path.join(home, "projects", leafSlug))) {
    const prof = profiles.find((p) => p.project === leafSlug);
    if (!prof) return leafSlug;
    if (!conflictsWithCwd(prof) && !(prof.visibility !== "public" && prof.repoRemote && !cwdRemote)) {
      return leafSlug;
    }
  }
  return null;
}

/**
 * Single source of truth for skills: canonical cards in `skills/*.md`.
 * Matches skills whose `applies_to` includes `<project>` or `*`, OR referenced by `PROJECT.md`'s `skills` list.
 */
export function listSkillsForProject(home: string, project: string): Card[] {
  const slug = slugify(project);
  const prof = parseProjectProfile(home, slug);
  const profRefs = new Set((prof?.skills || []).map((s) => slugify(s)));
  const skillsDir = path.join(home, "skills");
  if (!fs.existsSync(skillsDir)) return [];

  const out: Card[] = [];
  const seenTitles = new Set<string>();
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
    const c = parseCardMd(path.join(skillsDir, ent.name), home);
    if (!c || c.status !== "active") continue;
    // Privacy invariant: private skill cards ONLY surface for projects listed in their applies_to
    if (isSkillEffectivelyPrivate(home, c) && !c.appliesTo.includes(slug)) continue;
    const matched =
      c.appliesTo.includes(slug) ||
      c.appliesTo.includes("*") ||
      c.project === slug ||
      profRefs.has(slugify(c.title)) ||
      profRefs.has(slugify(c.id));
    const titleKey = slugify(c.title);
    if (matched && !seenTitles.has(titleKey)) {
      seenTitles.add(titleKey);
      out.push(c);
    }
  }
  return out;
}

// ============================================================
// Bidirectional Manifest & Git Drift Scanner (<20ms per repo)
// ============================================================

const AUTO_BUILD_CMDS = new Set([
  "npm run build",
  "pnpm run build",
  "yarn build",
  "bun run build",
  "cargo build --release",
  "go build ./...",
]);

const AUTO_TEST_CMDS = new Set([
  "npm test",
  "pnpm test",
  "yarn test",
  "bun test",
  "bun run test",
  "cargo test",
  "pytest",
  "go test ./...",
]);

const GIT_DRIFT_COMMIT_THRESHOLD = 20;

export function scanRepo(
  home: string,
  repoDir: string,
  opts: { project?: string; initProfile?: boolean; apply?: boolean; visibility?: Visibility } = {}
): ScanReport {
  const absRepo = path.resolve(repoDir);
  if (!fs.existsSync(absRepo)) {
    throw new Error(`Repository path does not exist: ${absRepo}`);
  }
  if (opts.visibility !== undefined) validateVisibility(opts.visibility);

  const gitRemote = getGitRemoteUrl(absRepo);
  let project: string;
  if (opts.project) {
    project = slugify(opts.project);
  } else {
    const resolved = resolveProjectFromCwd(home, absRepo);
    if (resolved) {
      project = resolved;
    } else {
      const baseSlug = slugify(path.basename(absRepo));
      const existingBase = parseProjectProfile(home, baseSlug);
      const localMapped = getLocalRepoPath(home, baseSlug);
      const normAbs = absRepo.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
      const normMapped = localMapped ? path.resolve(localMapped).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "") : "";
      const conflicts =
        existingBase &&
        ((gitRemote && existingBase.repoRemote && existingBase.repoRemote !== gitRemote) ||
          (normMapped && normMapped !== normAbs && fs.existsSync(localMapped!)));
      if (conflicts) {
        const parentSlug = slugify(path.basename(path.dirname(absRepo)));
        project = slugify(`${parentSlug}-${baseSlug}`);
      } else {
        project = baseSlug;
      }
    }
  }

  const stack = new Set<string>();
  const tools = new Set<string>();
  const entryPoints: string[] = [];
  let buildCmd = "";
  let testCmd = "";
  const detectedSkills: DetectedLocalSkill[] = [];

  // 1. package.json
  const pkgPath = path.join(absRepo, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scriptsBlob = JSON.stringify(pkg.scripts || {});
      const pmField = typeof pkg.packageManager === "string" ? pkg.packageManager.toLowerCase() : "";

      let runner: "bun" | "pnpm" | "yarn" | "npm" = "npm";
      if (
        pmField.startsWith("bun@") ||
        fs.existsSync(path.join(absRepo, "bun.lock")) ||
        fs.existsSync(path.join(absRepo, "bun.lockb")) ||
        scriptsBlob.includes("bun ")
      ) {
        runner = "bun";
      } else if (pmField.startsWith("pnpm@") || fs.existsSync(path.join(absRepo, "pnpm-lock.yaml"))) {
        runner = "pnpm";
      } else if (pmField.startsWith("yarn@") || fs.existsSync(path.join(absRepo, "yarn.lock"))) {
        runner = "yarn";
      }

      stack.add(runner === "bun" ? "Bun" : "Node.js");
      if (runner === "pnpm") tools.add("pnpm");
      if (runner === "yarn") tools.add("Yarn");

      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (
        deps.typescript ||
        fs.existsSync(path.join(absRepo, "tsconfig.json")) ||
        fs.existsSync(path.join(absRepo, "src", "cli.ts")) ||
        fs.existsSync(path.join(absRepo, "src", "index.ts"))
      ) {
        stack.add("TypeScript");
      }
      if (deps.react) stack.add("React");
      if (deps.next) stack.add("Next.js");
      if (deps.vite) tools.add("Vite");
      if (deps.tailwindcss) tools.add("Tailwind CSS");
      if (deps.firebase || deps["firebase-admin"]) tools.add("Firebase");
      if (deps.three) stack.add("Three.js");
      if (deps.electron) stack.add("Electron");

      if (pkg.scripts?.build) {
        buildCmd = runner === "yarn" ? "yarn build" : `${runner} run build`;
      }
      if (pkg.scripts?.test) {
        const rawTestScript = String(pkg.scripts.test).trim();
        if (runner === "bun") {
          // `bun test` invokes Bun's built-in test runner directly, bypassing package.json scripts.test!
          testCmd = /^bun\s+test(?:\s|$)/.test(rawTestScript) ? "bun test" : "bun run test";
        } else {
          testCmd = `${runner} test`;
        }
      }
      if (pkg.main && fs.existsSync(path.join(absRepo, pkg.main))) entryPoints.push(pkg.main);
    } catch {}
  }

  // 2. Cargo.toml
  if (fs.existsSync(path.join(absRepo, "Cargo.toml"))) {
    stack.add("Rust");
    tools.add("Cargo");
    if (!buildCmd) buildCmd = "cargo build --release";
    if (!testCmd) testCmd = "cargo test";
    if (fs.existsSync(path.join(absRepo, "src", "main.rs"))) entryPoints.push("src/main.rs");
  }

  // 3. Python manifests
  if (fs.existsSync(path.join(absRepo, "pyproject.toml")) || fs.existsSync(path.join(absRepo, "requirements.txt"))) {
    stack.add("Python");
    if (fs.existsSync(path.join(absRepo, "uv.lock"))) tools.add("uv");
    if (!testCmd) testCmd = "pytest";
  }

  // 4. Go / Flutter / Android / Firebase / Docker
  if (fs.existsSync(path.join(absRepo, "go.mod"))) {
    stack.add("Go");
    if (!buildCmd) buildCmd = "go build ./...";
    if (!testCmd) testCmd = "go test ./...";
  }
  if (fs.existsSync(path.join(absRepo, "pubspec.yaml"))) stack.add("Flutter/Dart");
  if (fs.existsSync(path.join(absRepo, "build.gradle")) || fs.existsSync(path.join(absRepo, "build.gradle.kts"))) {
    stack.add("Android/Gradle");
    tools.add("Gradle");
  }
  if (fs.existsSync(path.join(absRepo, "firebase.json"))) tools.add("Firebase");
  if (fs.existsSync(path.join(absRepo, "Dockerfile"))) tools.add("Docker");

  // 5. Common entry points
  for (const cand of ["src/cli.ts", "src/index.ts", "src/main.ts", "src/App.tsx", "main.py", "app.py", "index.html"]) {
    if (fs.existsSync(path.join(absRepo, cand)) && !entryPoints.includes(cand)) {
      entryPoints.push(cand);
    }
  }

  // 6. Local skill directories
  for (const relSkillRoot of ["skills", ".agents/skills", ".gemini/skills"]) {
    const sr = path.join(absRepo, relSkillRoot);
    if (!fs.existsSync(sr)) continue;
    for (const ent of fs.readdirSync(sr, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const skillFile = path.join(sr, ent.name, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        detectedSkills.push({ name: ent.name, path: `${relSkillRoot}/${ent.name}/SKILL.md` });
      }
    }
  }

  // 7. Git HEAD
  let gitHead = "";
  if (fs.existsSync(path.join(absRepo, ".git"))) {
    const res = spawnSync("git", ["-C", absRepo, "log", "-1", "--format=%h %cs %s"], {
      encoding: "utf8",
      timeout: 2000,
    });
    if (res.status === 0) gitHead = (res.stdout || "").trim().slice(0, 80);
  }

  const detectedStack = [...stack];
  const detectedTools = [...tools];
  const existing = parseProjectProfile(home, project);
  const drift: string[] = [];
  let profileCreated = false;
  let profileApplied = false;

  // Always record machine-local repo path mapping
  setLocalRepoPath(home, project, absRepo);

  const registerDetectedSkills = (isPrivate: boolean) => {
    const skillsDir = path.join(home, "skills");
    const existingPublicByTitle = new Set<string>();
    const existingForProj = new Set(listSkillsForProject(home, project).map((s) => slugify(s.title)));
    if (fs.existsSync(skillsDir)) {
      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
        const c = parseCardMd(path.join(skillsDir, ent.name), home);
        if (c && c.status === "active" && !isSkillEffectivelyPrivate(home, c)) {
          existingPublicByTitle.add(slugify(c.title));
        }
      }
    }
    for (const ds of detectedSkills) {
      const key = slugify(ds.name);
      // If already mapped to this project, or a canonical public skill with this title already exists
      // (which PROJECT.md references via `skills: [name]`), do NOT create a duplicate card!
      if (existingForProj.has(key) || existingPublicByTitle.has(key)) continue;
      addCard(home, {
        project: "skills",
        title: ds.name,
        cardType: "skill",
        visibility: isPrivate ? "private" : "public",
        body: isPrivate
          ? `Local skill at \`${ds.path}\`.`
          : `Project-local skill discovered in \`${project}\` at \`${ds.path}\`.`,
        tags: isPrivate ? ["local-skill"] : [project, "local-skill"],
        appliesTo: [project],
        skillPath: ds.path,
        triggerWhen: isPrivate ? "When working in this project" : `When working in ${project}`,
        lastVerified: todayIso(),
        author: "memtree-scan",
      });
    }
  };

  const DETECTABLE_STACK = new Set([
    "bun",
    "node.js",
    "typescript",
    "react",
    "next.js",
    "three.js",
    "electron",
    "rust",
    "python",
    "go",
    "flutter/dart",
    "android/gradle",
  ]);
  const DETECTABLE_TOOLS = new Set(["vite", "tailwind css", "firebase", "docker", "cargo", "uv", "gradle", "pnpm", "yarn"]);

  if (!existing && opts.initProfile) {
    const initVis = opts.visibility ?? "public";
    upsertProjectProfile(home, project, {
      purpose: `${project} repository (auto-bootstrapped — fill in 1-line purpose)`,
      status: "active",
      visibility: initVis,
      repoPath: absRepo,
      repoRemote: gitRemote,
      stack: detectedStack,
      tools: detectedTools,
      entryPoints,
      buildCmd,
      testCmd,
      skills: detectedSkills.map((s) => s.name),
      lastCommit: gitHead,
      lastVerified: todayIso(),
    });
    registerDetectedSkills(initVis === "private");
    profileCreated = true;
    saveProjectDrift(home, project, []);
  } else if (existing) {
    // Bidirectional diff: added AND removed manifest-detectable stack/tools, changed commands, local skills, major git divergence
    const exStack = new Set(existing.stack.map((s) => s.toLowerCase()));
    const detStack = new Set(detectedStack.map((s) => s.toLowerCase()));
    const addedStack = detectedStack.filter((s) => !exStack.has(s.toLowerCase()));
    const removedStack =
      detectedStack.length > 0
        ? existing.stack.filter((s) => DETECTABLE_STACK.has(s.toLowerCase()) && !detStack.has(s.toLowerCase()))
        : [];
    if (addedStack.length > 0) drift.push(`Stack added: ${addedStack.join(", ")}`);
    if (removedStack.length > 0) drift.push(`Stack removed from manifest: ${removedStack.join(", ")}`);

    const exTools = new Set(existing.tools.map((t) => t.toLowerCase()));
    const detTools = new Set(detectedTools.map((t) => t.toLowerCase()));
    const addedTools = detectedTools.filter((t) => !exTools.has(t.toLowerCase()));
    const removedTools = existing.tools.filter(
      (t) => DETECTABLE_TOOLS.has(t.toLowerCase()) && !detTools.has(t.toLowerCase())
    );
    if (addedTools.length > 0) drift.push(`Tools added: ${addedTools.join(", ")}`);
    if (removedTools.length > 0) drift.push(`Tools no longer in manifest: ${removedTools.join(", ")}`);

    const isCustomBuild = Boolean(existing.buildCmd && !AUTO_BUILD_CMDS.has(existing.buildCmd));
    if (buildCmd && existing.buildCmd && buildCmd !== existing.buildCmd && !isCustomBuild) {
      drift.push(`build_cmd changed: profile='${existing.buildCmd}' vs manifest='${buildCmd}'`);
    } else if (buildCmd && !existing.buildCmd) {
      drift.push(`build_cmd detected: '${buildCmd}'`);
    }

    const isCustomTest = Boolean(existing.testCmd && !AUTO_TEST_CMDS.has(existing.testCmd));
    if (testCmd && existing.testCmd && testCmd !== existing.testCmd && !isCustomTest) {
      drift.push(`test_cmd changed: profile='${existing.testCmd}' vs manifest='${testCmd}'`);
    } else if (testCmd && !existing.testCmd) {
      drift.push(`test_cmd detected: '${testCmd}'`);
    }

    const exSkills = new Set(existing.skills.map((s) => slugify(s)));
    const detSkills = new Set(detectedSkills.map((s) => slugify(s.name)));
    const addedSkills = detectedSkills.filter((s) => !exSkills.has(slugify(s.name))).map((s) => s.name);
    // Only flag missing local skills whose canonical skill card actually points to a repo-local skill path
    const mappedSkillCards = new Map(listSkillsForProject(home, project).map((c) => [slugify(c.title), c]));
    const removedSkills = existing.skills.filter((s) => {
      const card = mappedSkillCards.get(slugify(s));
      const p = (card?.skillPath || "").replace(/\\/g, "/");
      const isRepoLocal = p.startsWith("skills/") || p.startsWith(".agents/skills/") || p.startsWith(".gemini/skills/");
      return isRepoLocal && !detSkills.has(slugify(s));
    });
    if (addedSkills.length > 0) drift.push(`Local skills added: ${addedSkills.join(", ")}`);
    if (removedSkills.length > 0) drift.push(`Local skills missing: ${removedSkills.join(", ")}`);

    // Only alert git drift on significant divergence (>= threshold commits or non-ancestor rebase), not every single commit
    if (gitHead && existing.lastCommit) {
      const oldHash = existing.lastCommit.split(" ")[0];
      const newHash = gitHead.split(" ")[0];
      if (oldHash && newHash && oldHash !== newHash) {
        const anc = spawnSync("git", ["-C", absRepo, "merge-base", "--is-ancestor", oldHash, "HEAD"], {
          encoding: "utf8",
          timeout: 1500,
        });
        if (anc.status === 0) {
          const cnt = spawnSync("git", ["-C", absRepo, "rev-list", "--count", `${oldHash}..HEAD`], {
            encoding: "utf8",
            timeout: 1500,
          });
          const ahead = Number.parseInt((cnt.stdout || "").trim(), 10);
          if (Number.isFinite(ahead) && ahead >= GIT_DRIFT_COMMIT_THRESHOLD) {
            drift.push(`Git HEAD is ${ahead} commits ahead of verified commit '${oldHash}' (${gitHead})`);
          }
        } else if (anc.status === 1) {
          drift.push(`Git history diverged from verified commit '${oldHash}' -> '${gitHead}'`);
        }
      }
    }

    const age = daysSinceIso(existing.lastVerified);
    if (age !== null && age > 30) {
      drift.push(`Profile last verified ${age} days ago (${existing.lastVerified})`);
    }

    if (opts.apply) {
      registerDetectedSkills(existing.visibility === "private");
      const mergedSkills = [...new Set([...existing.skills, ...detectedSkills.map((s) => s.name)])];
      const curatedStack = existing.stack.filter((s) => !DETECTABLE_STACK.has(s.toLowerCase()));
      const mergedStack = detectedStack.length ? [...new Set([...detectedStack, ...curatedStack])] : existing.stack;
      const curatedTools = existing.tools.filter((t) => !DETECTABLE_TOOLS.has(t.toLowerCase()));
      const mergedTools = [...new Set([...detectedTools, ...curatedTools])];
      upsertProjectProfile(home, project, {
        repoPath: absRepo,
        repoRemote: gitRemote || existing.repoRemote,
        stack: mergedStack,
        tools: mergedTools,
        entryPoints: entryPoints.length ? entryPoints : existing.entryPoints,
        // Preserve custom user-configured build/test commands during --apply
        buildCmd: isCustomBuild ? existing.buildCmd : buildCmd || existing.buildCmd,
        testCmd: isCustomTest ? existing.testCmd : testCmd || existing.testCmd,
        skills: mergedSkills,
        lastCommit: gitHead || existing.lastCommit,
        lastVerified: todayIso(),
      });
      profileApplied = true;
      saveProjectDrift(home, project, []);
    } else {
      saveProjectDrift(home, project, drift);
    }
  }

  return {
    project,
    repoPath: absRepo,
    detectedStack,
    detectedTools,
    detectedEntryPoints: entryPoints,
    detectedBuildCmd: buildCmd,
    detectedTestCmd: testCmd,
    detectedSkills,
    gitHead,
    gitRemote,
    profileExists: Boolean(existing) || profileCreated,
    profileCreated,
    profileApplied,
    drift,
  };
}

// ============================================================
// Card CRUD, Inbox, Dreams & Token-Budgeted Identity-First Wake
// ============================================================

export function listMarkdownFiles(home: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".md") && ent.name !== "GOAL.md") {
        out.push(full);
      }
    }
  };
  walk(path.join(home, "projects"));
  walk(path.join(home, "skills"));
  return out;
}

export function findCardFileById(home: string, targetId: string): { file: string; card: Card } | null {
  for (const file of listMarkdownFiles(home)) {
    const card = parseCardMd(file, home);
    if (card && card.id === targetId) {
      return { file, card };
    }
  }
  return null;
}

export function refreshProjectGoal(home: string, project: string): void {
  const proj = slugify(project);
  if (proj === "skills" || proj === "global") return;
  const projDir = path.join(home, "projects", proj);
  if (!fs.existsSync(projDir)) return;
  const cards: Card[] = [];
  for (const ent of fs.readdirSync(projDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".md") || ent.name === "PROJECT.md" || ent.name === "GOAL.md") continue;
    const c = parseCardMd(path.join(projDir, ent.name), home);
    if (c && c.status === "active") cards.push(c);
  }
  cards.sort((a, b) => b.updated - a.updated);
  let goal = `# ${proj} — Recent Activity\n\nActive cards: ${cards.length}\n\n## Recent Highlights\n`;
  for (const c of cards.slice(0, 8)) {
    goal += `- [${c.cardType}] **${c.title}** (\`${c.id}\`)\n`;
  }
  fs.writeFileSync(path.join(projDir, "GOAL.md"), goal, "utf8");
}

export function refreshTrunkMemory(home: string): number {
  const byProjCount = new Map<string, number>();
  for (const file of listMarkdownFiles(home)) {
    if (path.basename(file) === "PROJECT.md") continue;
    const c = parseCardMd(file, home);
    if (c && c.status === "active" && c.project !== "skills" && c.project !== "global") {
      byProjCount.set(c.project, (byProjCount.get(c.project) || 0) + 1);
    }
  }

  const profiles = new Map<string, ProjectProfile>();
  for (const p of listAllProfiles(home)) {
    profiles.set(p.project, p);
    if (!byProjCount.has(p.project)) byProjCount.set(p.project, 0);
  }

  const sortedProjects = [...byProjCount.keys()].sort();
  let trunk =
    "# MemTree Index (Trunk)\n\n| Project Branch | Status | Purpose | Active Cards |\n| --- | --- | --- | ---: |\n";
  for (const proj of sortedProjects) {
    if (proj === "skills" || proj === "global") continue;
    const prof = profiles.get(proj);
    const status = prof?.status || "active";
    // Private projects are strictly excluded from the shared Trunk index!
    if (prof?.visibility !== "private") {
      const purpose = prof?.purpose ? escapeMdCell(prof.purpose.slice(0, 72)) : "_(add via `memtree profile`)_";
      trunk += `| \`${proj}\` | ${status} | ${purpose} | ${byProjCount.get(proj) || 0} |\n`;
    }
  }
  fs.writeFileSync(path.join(home, "MEMORY.md"), trunk, "utf8");
  return sortedProjects.filter((p) => p !== "skills" && p !== "global").length;
}

export function markCardStatus(home: string, targetId: string, newStatus: CardStatus): Card | null {
  validateCardStatus(newStatus);
  for (const file of listMarkdownFiles(home)) {
    if (path.basename(file) === "PROJECT.md") continue;
    const card = parseCardMd(file, home);
    if (card && card.id === targetId) {
      card.status = newStatus;
      card.updated = nowSecs();
      fs.writeFileSync(file, formatCardMd(card), "utf8");
      refreshProjectGoal(home, card.project);
      refreshTrunkMemory(home);
      return card;
    }
  }
  return null;
}

export function addCard(
  home: string,
  opts: {
    project: string;
    title: string;
    cardType?: string;
    body: string;
    tags?: string[];
    supersedes?: string | null;
    visibility?: Visibility;
    appliesTo?: string[];
    skillPath?: string | null;
    triggerWhen?: string | null;
    version?: string | null;
    lastVerified?: string | null;
    author?: string | null;
    allowSecrets?: boolean;
  }
): Card {
  initVault(home);
  if (opts.visibility !== undefined) validateVisibility(opts.visibility);
  assertNoSecrets([opts.title, opts.body, opts.triggerWhen, ...(opts.tags || [])], opts.allowSecrets);

  const projSlug = slugify(opts.project);
  const cardType = opts.cardType || "note";
  const dir = cardType === "skill" ? path.join(home, "skills") : path.join(home, "projects", projSlug);
  fs.mkdirSync(dir, { recursive: true });

  const ts = nowSecs();
  const appliesTo = (opts.appliesTo || []).map((p) => (p === "*" ? "*" : slugify(p)));
  const lastVerified = opts.lastVerified || (cardType === "skill" ? todayIso() : null);
  const author = opts.author !== undefined ? opts.author : process.env.MEMTREE_AUTHOR?.trim() || null;

  let visibility: Visibility = opts.visibility || getProjectVisibility(home, projSlug);
  if (cardType !== "skill" && projSlug !== "skills" && projSlug !== "global" && getProjectVisibility(home, projSlug) !== "public") {
    visibility = "private";
  }
  if (cardType === "skill" && isSkillEffectivelyPrivate(home, { visibility, project: projSlug, cardType, appliesTo })) {
    visibility = "private";
  }

  // Generate random unique ID and write exclusively (wx) so addCard NEVER overwrites an existing file
  let card: Card | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const rand = randomHexId(6);
    const id = `${projSlug}_${rand}`;
    const filename = `${slugify(opts.title)}-${rand.slice(-6)}.md`;
    const fullPath = path.join(dir, filename);
    const relPath = path.relative(home, fullPath).replace(/\\/g, "/");
    const candidate: Card = {
      id,
      title: opts.title,
      project: projSlug,
      cardType,
      status: "active",
      visibility,
      tags: opts.tags || [],
      links: extractWikilinks(opts.body),
      supersedes: opts.supersedes || null,
      updated: ts,
      appliesTo,
      skillPath: opts.skillPath || null,
      triggerWhen: opts.triggerWhen || null,
      version: opts.version || null,
      lastVerified,
      author,
      body: opts.body,
      relPath,
    };
    try {
      fs.writeFileSync(fullPath, formatCardMd(candidate), { encoding: "utf8", flag: "wx" });
      card = candidate;
      break;
    } catch (err: any) {
      if (err?.code === "EEXIST") continue;
      throw err;
    }
  }
  if (!card) {
    throw new Error("Failed to allocate a unique card filename after 8 attempts.");
  }

  if (card.supersedes) {
    markCardStatus(home, card.supersedes, "superseded");
  }
  refreshProjectGoal(home, projSlug);
  refreshTrunkMemory(home);
  return card;
}

export function editCard(
  home: string,
  targetId: string,
  patch: {
    title?: string;
    cardType?: string;
    status?: CardStatus;
    visibility?: Visibility;
    body?: string;
    tags?: string[];
    appliesTo?: string[];
    skillPath?: string | null;
    triggerWhen?: string | null;
    version?: string | null;
    lastVerified?: string | null;
    author?: string | null;
    allowSecrets?: boolean;
  }
): Card {
  initVault(home);
  if (patch.visibility !== undefined) validateVisibility(patch.visibility);
  if (patch.status !== undefined) validateCardStatus(patch.status);
  assertNoSecrets([patch.title, patch.body, patch.triggerWhen, ...(patch.tags || [])], patch.allowSecrets);

  const found = findCardFileById(home, targetId);
  if (!found) throw new Error(`Card not found: ${targetId}`);
  if (path.basename(found.file) === "PROJECT.md") {
    throw new Error(`Card ${targetId} is a PROJECT.md profile; use profile update instead.`);
  }

  const existing = found.card;
  const body = patch.body !== undefined ? patch.body : existing.body;
  const updatedCard: Card = {
    ...existing,
    title: patch.title !== undefined ? patch.title : existing.title,
    cardType: patch.cardType !== undefined ? patch.cardType : existing.cardType,
    status: patch.status !== undefined ? patch.status : existing.status,
    visibility: patch.visibility !== undefined ? patch.visibility : existing.visibility,
    body,
    tags: patch.tags !== undefined ? patch.tags : existing.tags,
    links: extractWikilinks(body),
    appliesTo:
      patch.appliesTo !== undefined
        ? patch.appliesTo.map((p) => (p === "*" ? "*" : slugify(p)))
        : existing.appliesTo,
    skillPath: patch.skillPath !== undefined ? patch.skillPath : existing.skillPath,
    triggerWhen: patch.triggerWhen !== undefined ? patch.triggerWhen : existing.triggerWhen,
    version: patch.version !== undefined ? patch.version : existing.version,
    lastVerified: patch.lastVerified !== undefined ? patch.lastVerified : existing.lastVerified,
    author: patch.author !== undefined ? patch.author : existing.author,
    updated: nowSecs(),
  };

  fs.writeFileSync(found.file, formatCardMd(updatedCard), "utf8");
  refreshProjectGoal(home, updatedCard.project);
  refreshTrunkMemory(home);
  return updatedCard;
}

export function deleteCard(home: string, targetId: string): { id: string; relPath: string; project: string } {
  initVault(home);
  const found = findCardFileById(home, targetId);
  if (!found) throw new Error(`Card not found: ${targetId}`);
  if (path.basename(found.file) === "PROJECT.md") {
    throw new Error(`Refusing to delete PROJECT.md profile (${targetId}); archive it with status="archived" instead.`);
  }
  fs.unlinkSync(found.file);
  refreshProjectGoal(home, found.card.project);
  refreshTrunkMemory(home);
  return { id: found.card.id, relPath: found.card.relPath, project: found.card.project };
}

export function appendInbox(
  home: string,
  project: string,
  text: string,
  opts: { author?: string | null; allowSecrets?: boolean } = {}
): void {
  initVault(home);
  assertNoSecrets([text], opts.allowSecrets);
  const qPath = path.join(home, "inbox", "queue.jsonl");
  const entry: InboxEntry = {
    ts: nowSecs(),
    project: slugify(project),
    text: text.trim(),
    author: opts.author !== undefined ? opts.author : process.env.MEMTREE_AUTHOR?.trim() || null,
  };
  fs.appendFileSync(qPath, JSON.stringify(entry) + "\n", "utf8");
}

export function runDream(
  home: string,
  opts: { scanRepos?: boolean } = {}
): { digested: number; projectsRefreshed: number; driftAlerts: Array<{ project: string; drift: string[] }> } {
  initVault(home);
  let digested = 0;
  const inboxDir = path.join(home, "inbox");
  const qPath = path.join(inboxDir, "queue.jsonl");

  // Atomically rename queue.jsonl before reading so concurrent inbox appends are never lost
  const processingFiles: string[] = [];
  if (fs.existsSync(inboxDir)) {
    for (const ent of fs.readdirSync(inboxDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.startsWith("processing-") && ent.name.endsWith(".jsonl.tmp")) {
        processingFiles.push(path.join(inboxDir, ent.name));
      }
    }
  }
  if (fs.existsSync(qPath)) {
    try {
      const stat = fs.statSync(qPath);
      if (stat.size > 0) {
        const tmpPath = path.join(inboxDir, `processing-${Date.now()}-${randomHexId(4)}.jsonl.tmp`);
        fs.renameSync(qPath, tmpPath);
        processingFiles.push(tmpPath);
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  const seen = new Set<string>();
  for (const procFile of processingFiles) {
    if (!fs.existsSync(procFile)) continue;
    const lines = fs.readFileSync(procFile, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as InboxEntry;
        const norm = (entry.text || "").trim();
        if (norm.length < 8) continue;
        const sig = hashId(`${entry.project}|${norm}`);
        if (seen.has(sig)) continue;
        seen.add(sig);
        const title = norm.split(/\r?\n/)[0].slice(0, 64) || "Captured note";
        addCard(home, {
          project: entry.project,
          title,
          cardType: "note",
          body: norm,
          tags: ["inbox"],
          author: entry.author || "inbox",
          allowSecrets: true, // Already checked on appendInbox; never drop queued notes during dream
        });
        digested++;
      } catch {}
    }
    fs.rmSync(procFile, { force: true });
  }

  const profiles = listAllProfiles(home);
  const driftAlerts: Array<{ project: string; drift: string[] }> = [];
  if (opts.scanRepos) {
    for (const prof of profiles) {
      const localPath = getLocalRepoPath(home, prof.project);
      if (localPath && fs.existsSync(localPath)) {
        try {
          const rep = scanRepo(home, localPath, { project: prof.project });
          if (rep.drift.length > 0) {
            driftAlerts.push({ project: prof.project, drift: rep.drift });
          }
        } catch {}
      }
    }
  }

  const allProjects = new Set<string>();
  for (const p of profiles) allProjects.add(p.project);
  for (const file of listMarkdownFiles(home)) {
    if (path.basename(file) === "PROJECT.md") continue;
    const c = parseCardMd(file, home);
    if (c && c.project !== "skills" && c.project !== "global") allProjects.add(c.project);
  }

  for (const proj of [...allProjects].sort()) {
    refreshProjectGoal(home, proj);
  }
  const projectsRefreshed = refreshTrunkMemory(home);
  return { digested, projectsRefreshed, driftAlerts };
}

function truncateToChars(text: string, maxChars: number, suffix = "…"): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return text.slice(0, maxChars - suffix.length).trimEnd() + suffix;
}

/**
 * Token-budgeted, Identity-First Wake-Up:
 * Strictly enforces `budget` tokens (default 600) by prioritizing:
 *   1. Active Project Identity (`PROJECT.md`) + Drift Alerts (highest priority)
 *   2. Mapped Canonical Skills (`skills/*.md`)
 *   3. `USER.md`
 *   4. `MEMORY.md` Trunk table (excludes private projects; trims excess rows if over budget)
 *   5. `GOAL.md` Recent Activity highlights (trimmed first if over budget)
 */
export function wakeContext(home: string, opts: { project?: string; cwd?: string; budget?: number } = {}): string {
  const maxTokens = Math.max(1, opts.budget ?? 600);
  const maxChars = maxTokens * 4;
  const resolvedProject = opts.project
    ? slugify(opts.project)
    : opts.cwd
      ? resolveProjectFromCwd(home, opts.cwd)
      : null;

  // Build individual blocks
  let userBlock = "";
  const userPath = path.join(home, "USER.md");
  if (fs.existsSync(userPath)) userBlock = fs.readFileSync(userPath, "utf8").trim();

  let trunkBlock = "";
  const memPath = path.join(home, "MEMORY.md");
  if (fs.existsSync(memPath)) trunkBlock = fs.readFileSync(memPath, "utf8").trim();

  let identityBlock = "";
  let skillsBlock = "";
  let driftBlock = "";
  let goalBlock = "";

  if (resolvedProject) {
    const profPath = path.join(home, "projects", resolvedProject, "PROJECT.md");
    if (fs.existsSync(profPath)) {
      const raw = fs.readFileSync(profPath, "utf8");
      const clean = raw.startsWith("---") ? raw.replace(/^---[\s\S]*?\n---\s*/, "").trim() : raw.trim();
      identityBlock = `## Active Project Identity (${resolvedProject})\n\n${clean}`;
    }

    const driftEntry = loadDriftCache(home)[resolvedProject];
    if (driftEntry && driftEntry.alerts.length > 0) {
      driftBlock =
        `## Drift Alerts (${driftEntry.checkedAt})\n` +
        driftEntry.alerts.map((a) => `- [DRIFT] ${a}`).join("\n");
    }

    const mappedSkills = listSkillsForProject(home, resolvedProject);
    if (mappedSkills.length > 0) {
      const sLines = ["## Mapped Skills"];
      for (const s of mappedSkills) {
        const age = daysSinceIso(s.lastVerified);
        const stale = age !== null && age > 90 ? ` [STALE: ${age}d]` : !s.lastVerified ? " [UNVERIFIED]" : "";
        const ver = s.version ? ` v${s.version}` : "";
        const pth = s.skillPath ? ` | path: \`${s.skillPath}\`` : "";
        const trig = s.triggerWhen ? ` | trigger: ${s.triggerWhen}` : "";
        sLines.push(`- **${s.title}**${ver}${pth}${trig} (verified: ${s.lastVerified || "unknown"}${stale})`);
      }
      skillsBlock = sLines.join("\n");
    }

    const goalPath = path.join(home, "projects", resolvedProject, "GOAL.md");
    if (fs.existsSync(goalPath)) {
      goalBlock = fs.readFileSync(goalPath, "utf8").trim();
    }
  }

  // Assemble in display order, strictly enforcing token budget (out.length <= maxChars)
  const assemble = (u: string, t: string, id: string, dr: string, sk: string, g: string) =>
    [u, t, id, dr, sk, g].filter(Boolean).join("\n\n") + "\n";

  let out = assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock);
  if (out.length <= maxChars) return out;

  // Step 1: Trim GOAL.md recent highlights line by line
  if (goalBlock) {
    const gLines = goalBlock.split(/\r?\n/);
    while (gLines.length > 2 && assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, gLines.join("\n")).length > maxChars) {
      gLines.pop();
    }
    goalBlock = gLines.length > 2 ? gLines.join("\n") : "";
    out = assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock);
    if (out.length <= maxChars) return out;
  }

  // Step 2: Trim Trunk table rows (keep header + as many rows as fit + omitted summary)
  if (trunkBlock) {
    const tLines = trunkBlock.split(/\r?\n/);
    const header = tLines.slice(0, 4);
    const rows = tLines.slice(4).filter((l) => l.startsWith("|"));
    const kept: string[] = [];
    for (const row of rows) {
      const candidate = [...header, ...kept, row, `| _(+${rows.length - kept.length - 1} more projects)_ | | Run \`memtree status\` | |`].join("\n");
      if (assemble(userBlock, candidate, identityBlock, driftBlock, skillsBlock, goalBlock).length <= maxChars) {
        kept.push(row);
      } else {
        break;
      }
    }
    const omitted = rows.length - kept.length;
    trunkBlock =
      omitted > 0
        ? [...header, ...kept, `| _(+${omitted} more projects)_ | | Run \`memtree status\` | |`].join("\n")
        : [...header, ...kept].join("\n");
    out = assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock);
    if (out.length <= maxChars) return out;
  }

  // Step 3: Trim USER.md (truncate to remaining space, or drop if identityBlock needs the room)
  if (userBlock) {
    const withoutUserLen = assemble("", trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock).length;
    const availForUser = maxChars - withoutUserLen - (withoutUserLen > 1 ? 2 : 0);
    if (availForUser >= 64) {
      userBlock = truncateToChars(userBlock, availForUser, "\n… (USER.md truncated to budget)");
    } else if (identityBlock || trunkBlock) {
      userBlock = "";
    } else {
      userBlock = truncateToChars(userBlock, Math.max(0, maxChars - 1), "…");
    }
    out = assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock);
    if (out.length <= maxChars) return out;
  }

  // Step 4: Trim skills line by line if still over budget
  if (skillsBlock) {
    const sLines = skillsBlock.split(/\r?\n/);
    while (sLines.length > 1 && assemble(userBlock, trunkBlock, identityBlock, driftBlock, sLines.join("\n"), goalBlock).length > maxChars) {
      sLines.pop();
    }
    skillsBlock = sLines.length > 1 ? sLines.join("\n") : "";
    out = assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock);
    if (out.length <= maxChars) return out;
  }

  // Step 5: Drop Trunk completely if still over budget (preserve active identity + drift)
  if (trunkBlock && (identityBlock || driftBlock)) {
    trunkBlock = "";
    out = assemble(userBlock, trunkBlock, identityBlock, driftBlock, skillsBlock, goalBlock);
    if (out.length <= maxChars) return out;
  }

  // Step 6: Hard cap final output to strictly respect maxChars
  if (out.length > maxChars) {
    const suffix = "\n… (truncated to budget)\n";
    if (maxChars > suffix.length + 10) {
      out = out.slice(0, maxChars - suffix.length).trimEnd() + suffix;
    } else {
      out = out.slice(0, maxChars);
    }
  }
  return out;
}

export function importMempalaceExport(home: string, exportDir: string): { imported: number; deduplicated: number } {
  initVault(home);
  let imported = 0;
  let deduplicated = 0;

  for (const wingEnt of fs.readdirSync(exportDir, { withFileTypes: true })) {
    if (!wingEnt.isDirectory()) continue;
    const wing = slugify(wingEnt.name);
    const wingDir = path.join(exportDir, wingEnt.name);
    const projDir = path.join(home, "projects", wing);
    fs.mkdirSync(projDir, { recursive: true });

    for (const rf of fs.readdirSync(wingDir, { withFileTypes: true })) {
      if (!rf.isFile() || !rf.name.endsWith(".md")) continue;
      const room = slugify(path.basename(rf.name, ".md"));
      const raw = fs.readFileSync(path.join(wingDir, rf.name), "utf8");
      const seenHashes = new Set<string>();

      for (const chunk of raw.split(/\r?\n## drawer_/)) {
        const trimmed = chunk.trim();
        if (!trimmed || trimmed.startsWith("# ")) continue;
        const lines = trimmed.split(/\r?\n/);
        const drawerId = (lines.shift() || "").trim();
        const bodyLines: string[] = [];
        for (const line of lines) {
          if (
            line.startsWith("| Field |") ||
            line.startsWith("|---") ||
            line.startsWith("| Source |") ||
            line.startsWith("| Filed |") ||
            line.startsWith("| Added by |") ||
            line === "---"
          ) {
            continue;
          }
          bodyLines.push(line.replace(/^> ?/, ""));
        }
        const body = bodyLines.join("\n").trim();
        if (body.length < 16) continue;
        const sig = hashId(body);
        if (seenHashes.has(sig)) {
          deduplicated++;
          continue;
        }
        seenHashes.add(sig);

        const firstLine = body.split(/\r?\n/).find((l) => l.trim().length > 0) || `${wing} ${room}`;
        const title = firstLine.replace(/^#+\s*/, "").trim().slice(0, 72) || `${wing} ${room}`;
        let suffix = drawerId.length >= 12 ? drawerId.slice(-12) : sig;
        let cardId = `${wing}_${suffix}`;
        let outPath = path.join(projDir, `${cardId}.md`);
        if (fs.existsSync(outPath)) {
          suffix = randomHexId(6);
          cardId = `${wing}_${suffix}`;
          outPath = path.join(projDir, `${cardId}.md`);
        }
        const card: Card = {
          id: cardId,
          title,
          project: wing,
          cardType: room,
          status: "active",
          visibility: "public",
          tags: [room],
          links: extractWikilinks(body),
          supersedes: null,
          updated: nowSecs(),
          appliesTo: [],
          skillPath: null,
          triggerWhen: null,
          version: null,
          lastVerified: null,
          author: "mempalace",
          body,
          relPath: `projects/${wing}/${cardId}.md`,
        };
        fs.writeFileSync(outPath, formatCardMd(card), { encoding: "utf8", flag: "wx" });
        imported++;
      }
    }
  }
  return { imported, deduplicated };
}
