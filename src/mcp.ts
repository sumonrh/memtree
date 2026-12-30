import path from "node:path";
import readline from "node:readline";
import * as idx from "./index";
import * as vault from "./vault";

const VERSION = "0.3.0";

const TOOLS = [
  {
    name: "memtree_search",
    description:
      "Fast (<15ms) token-budgeted search across MemTree using SQLite FTS5 BM25 + Hebbian/wikilink associative expansion. Auto-syncs changed Markdown files, enforces project-level visibility isolation at query time, and filters out superseded/paused/archived entries by default.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (Unicode/CJK/C++/C# supported)" },
        project: { type: "string", description: "Optional project branch filter (also matches mapped skills)" },
        limit: { type: "integer", description: "Max results (default 6)" },
        budget: { type: "integer", description: "Max token budget (default 400)" },
        include_superseded: { type: "boolean", description: "Include superseded/paused/archived entries (default false)" },
        include_private: { type: "boolean", description: "Include private projects in unscoped search (default false)" },
      },
      required: ["query"],
    },
  },
  {
    name: "memtree_profile",
    description:
      "Create or partially update a pinned project identity profile (projects/<project>/PROJECT.md). Preserves hand-written sections, header text, custom frontmatter, and last_verified unless explicitly updated.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project branch name" },
        purpose: { type: "string", description: "One-line project purpose" },
        status: { type: "string", enum: ["active", "paused", "archived"] },
        visibility: { type: "string", enum: ["public", "private"], description: "Private projects are excluded from MEMORY.md trunk and unscoped search" },
        milestone: { type: "string", description: "Current milestone" },
        repo_path: { type: "string", description: "Local repository path (stored machine-locally; portable repo_name and repo_remote saved in PROJECT.md)" },
        repo_remote: { type: "string", description: "Optional Git origin remote URL" },
        stack: { type: "array", items: { type: "string" } },
        tools: { type: "array", items: { type: "string" } },
        entry_points: { type: "array", items: { type: "string" } },
        build_cmd: { type: "string" },
        test_cmd: { type: "string" },
        constraints: { type: "array", items: { type: "string" } },
        skills: { type: "array", items: { type: "string" }, description: "Canonical skill titles/slugs referencing skills/*.md" },
        add_skill: { type: "string", description: "Single canonical skill title/slug to reference" },
        next_step: { type: "string" },
        last_verified: { type: "string", description: "YYYY-MM-DD" },
        notes: { type: "string" },
      },
      required: ["project"],
    },
  },
  {
    name: "memtree_add",
    description:
      "Save a clean Markdown memory card (decision, fix, goal, note, or canonical skill in skills/). Records author, blocks accidental secrets, and updates superseded cards and wake immediately.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project branch name (or 'skills' for canonical skills)" },
        title: { type: "string", description: "Short descriptive title" },
        type: { type: "string", description: "Card type: decision | fix | goal | note | skill" },
        body: { type: "string", description: "Concise Markdown body (supports [[wikilinks]])" },
        tags: { type: "array", items: { type: "string" } },
        visibility: { type: "string", enum: ["public", "private"] },
        supersedes: { type: "string", description: "Optional older card ID this card replaces" },
        applies_to: { type: "array", items: { type: "string" }, description: "Project slugs (or ['*']) this skill applies to" },
        path: { type: "string", description: "Skill or tool path on disk" },
        trigger: { type: "string", description: "When the agent should load/use this skill" },
        version: { type: "string" },
        last_verified: { type: "string", description: "YYYY-MM-DD verification date" },
        author: { type: "string", description: "Agent or user name that wrote this memory (defaults to MCP clientInfo.name)" },
      },
      required: ["project", "title", "body"],
    },
  },
  {
    name: "memtree_edit",
    description:
      "Edit an existing memory card by ID (title, body, type, status, visibility, tags, skill metadata, author) and immediately update the index.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID of the memory card to edit" },
        title: { type: "string" },
        type: { type: "string" },
        status: { type: "string", enum: ["active", "paused", "archived", "superseded"] },
        visibility: { type: "string", enum: ["public", "private"] },
        body: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        applies_to: { type: "array", items: { type: "string" } },
        path: { type: "string" },
        trigger: { type: "string" },
        version: { type: "string" },
        last_verified: { type: "string" },
        author: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "memtree_delete",
    description:
      "Delete a bad, obsolete, or erroneous memory card by ID from disk and SQLite index (refuses to delete PROJECT.md profiles).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID of the memory card to delete" },
      },
      required: ["id"],
    },
  },
  {
    name: "memtree_wake",
    description:
      "Strictly token-budgeted, identity-first wake-up context: USER.md + live public Trunk + pinned PROJECT.md + Drift Alerts + Mapped Canonical Skills + live Recent Activity highlights.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Optional active project branch" },
        cwd: { type: "string", description: "Optional working directory to auto-resolve project branch (via local path or Git remote)" },
        budget: { type: "integer", description: "Max token budget (default 600)" },
      },
    },
  },
  {
    name: "memtree_scan",
    description:
      "Zero-ML bidirectional manifest & git scanner (<20ms). Detects added/removed stack, tools, commands (bun/pnpm/yarn/npm/cargo/go/python), local skills, and significant git drift; preserves custom build/test commands and entry points on apply.",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: { type: "string", description: "Path to the local repository" },
        project: { type: "string", description: "Optional project branch slug" },
        visibility: { type: "string", enum: ["public", "private"], description: "Optional visibility when bootstrapping with init_profile" },
        init_profile: { type: "boolean", description: "Create PROJECT.md if missing (default false)" },
        apply: { type: "boolean", description: "Apply detected manifest/git changes to PROJECT.md while preserving curated fields and custom commands (default false)" },
      },
      required: ["repo_path"],
    },
  },
  {
    name: "memtree_read",
    description: "Read the full Markdown content of a specific memory card or profile by ID.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "memtree_inbox",
    description: "Non-blocking (<1ms) capture of a raw note into inbox/queue.jsonl for later Dreams digestion.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        text: { type: "string" },
        author: { type: "string" },
      },
      required: ["project", "text"],
    },
  },
  {
    name: "memtree_dream",
    description:
      "Run Dreams consolidation under an exclusive lock: atomically digest inbox queue, refresh MEMORY.md & GOAL.md, optionally scan repos for drift, and incrementally sync SQLite FTS5 index.",
    inputSchema: {
      type: "object",
      properties: {
        scan_repos: { type: "boolean", description: "Scan all locally-mapped repos for manifest & git drift (default false)" },
      },
    },
  },
  {
    name: "memtree_status",
    description: "Show MemTree stats: active/superseded cards, profiles, private counts, skills, Hebbian edges, public project branches (hides private project names unless include_private=true), and disk usage.",
    inputSchema: {
      type: "object",
      properties: {
        include_private: { type: "boolean", description: "Include private project names in project branch list (default false)" },
      },
    },
  },
];

export async function serveStdio(home: string): Promise<void> {
  vault.initVault(home);
  const db = idx.openDb(home);
  const watcher = idx.startVaultWatcher(home);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sessionAuthor: string | null = process.env.MEMTREE_AUTHOR?.trim() || null;
  let didStartupFullScan = false;

  const send = (obj: unknown) => {
    process.stdout.write(JSON.stringify(obj) + "\n");
  };

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let req: any;
      try {
        req = JSON.parse(trimmed);
      } catch (e: any) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${e.message}` } });
        continue;
      }

      if (req.id === undefined) continue;
      const method = req.method || "";
      const params = req.params || {};

      if (method === "initialize") {
        const clientName = typeof params?.clientInfo?.name === "string" ? params.clientInfo.name.trim() : "";
        if (clientName && !sessionAuthor) {
          sessionAuthor = clientName;
        }
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "memtree", version: VERSION },
          },
        });
      } else if (method === "ping") {
        send({ jsonrpc: "2.0", id: req.id, result: {} });
      } else if (method === "tools/list") {
        send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
      } else if (method === "tools/call") {
        try {
          if (!didStartupFullScan) {
            try {
              idx.syncIndex(home, db, { forceFullScan: true, dirtyRelPaths: watcher.drainDirty() });
            } catch {}
            didStartupFullScan = true;
          }
          const text = dispatch(
            home,
            db,
            watcher,
            params.name,
            params.arguments || {},
            sessionAuthor,
            didStartupFullScan
          );
          send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text }] } });
        } catch (e: any) {
          send({
            jsonrpc: "2.0",
            id: req.id,
            result: { isError: true, content: [{ type: "text", text: `Error: ${e.message}` }] },
          });
        }
      } else {
        send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    }
  } finally {
    watcher.close();
    db.close();
  }
}

function dispatch(
  home: string,
  db: any,
  watcher: idx.VaultWatcher,
  name: string,
  args: any,
  sessionAuthor: string | null,
  didStartupFullScan: boolean
): string {
  switch (name) {
    case "memtree_search": {
      const hits = idx.search(home, String(args.query || ""), {
        project: args.project,
        limit: args.limit ?? 6,
        tokenBudget: args.budget ?? 400,
        includeSuperseded: Boolean(args.include_superseded),
        includePrivate: Boolean(args.include_private),
        db,
        dirtyRelPaths: watcher.drainDirty(),
        watcherActive: watcher.active && didStartupFullScan,
      });
      return JSON.stringify(hits, null, 2);
    }
    case "memtree_profile": {
      const proj = String(args.project || "");
      if (!proj) throw new Error("Missing project");
      const status = args.status !== undefined ? vault.validateProjectStatus(args.status) : undefined;
      const visibility = args.visibility !== undefined ? vault.validateVisibility(args.visibility) : undefined;
      const prof = vault.upsertProjectProfile(home, proj, {
        purpose: args.purpose,
        status,
        visibility,
        milestone: args.milestone,
        repoPath: args.repo_path,
        repoRemote: args.repo_remote,
        stack: Array.isArray(args.stack) ? args.stack.map(String) : undefined,
        tools: Array.isArray(args.tools) ? args.tools.map(String) : undefined,
        entryPoints: Array.isArray(args.entry_points) ? args.entry_points.map(String) : undefined,
        buildCmd: args.build_cmd,
        testCmd: args.test_cmd,
        constraints: Array.isArray(args.constraints) ? args.constraints.map(String) : undefined,
        skills: Array.isArray(args.skills) ? args.skills.map(String) : undefined,
        addSkill: args.add_skill ? String(args.add_skill) : undefined,
        nextStep: args.next_step,
        lastVerified: args.last_verified,
        notes: args.notes,
      });
      const pCard = vault.parseCardMd(path.join(home, "projects", prof.project, "PROJECT.md"), home);
      if (pCard) idx.upsertCard(db, pCard, home);
      return JSON.stringify({ saved: `projects/${prof.project}/PROJECT.md`, profile: prof }, null, 2);
    }
    case "memtree_add": {
      const visibility = args.visibility !== undefined ? vault.validateVisibility(args.visibility) : undefined;
      const author = args.author !== undefined ? String(args.author) : sessionAuthor;
      const supersedes = args.supersedes ? String(args.supersedes) : null;
      const card = vault.addCard(home, {
        project: String(args.project || "global"),
        title: String(args.title || "Untitled"),
        cardType: String(args.type || "note"),
        body: String(args.body || ""),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        visibility,
        supersedes,
        appliesTo: Array.isArray(args.applies_to) ? args.applies_to.map(String) : [],
        skillPath: args.path ? String(args.path) : null,
        triggerWhen: args.trigger ? String(args.trigger) : null,
        version: args.version ? String(args.version) : null,
        lastVerified: args.last_verified ? String(args.last_verified) : null,
        author,
      });
      idx.upsertCard(db, card, home);
      const out: Record<string, unknown> = { saved: card.id, path: card.relPath, author: card.author };
      if (card.supersededMissing && supersedes) {
        out.warning = `Superseded card ID "${supersedes}" was not found.`;
      }
      return JSON.stringify(out, null, 2);
    }
    case "memtree_edit": {
      const id = String(args.id || "");
      if (!id) throw new Error("Missing id");
      const status = args.status !== undefined ? vault.validateCardStatus(args.status) : undefined;
      const visibility = args.visibility !== undefined ? vault.validateVisibility(args.visibility) : undefined;
      const updated = vault.editCard(home, id, {
        title: args.title !== undefined ? String(args.title) : undefined,
        cardType: args.type !== undefined ? String(args.type) : undefined,
        status,
        visibility,
        body: args.body !== undefined ? String(args.body) : undefined,
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        appliesTo: Array.isArray(args.applies_to) ? args.applies_to.map(String) : undefined,
        skillPath: args.path !== undefined ? String(args.path) : undefined,
        triggerWhen: args.trigger !== undefined ? String(args.trigger) : undefined,
        version: args.version !== undefined ? String(args.version) : undefined,
        lastVerified: args.last_verified !== undefined ? String(args.last_verified) : undefined,
        author: args.author !== undefined ? String(args.author) : undefined,
      });
      idx.upsertCard(db, updated, home);
      return JSON.stringify({ updated: updated.id, path: updated.relPath, status: updated.status }, null, 2);
    }
    case "memtree_delete": {
      const id = String(args.id || "");
      if (!id) throw new Error("Missing id");
      const res = vault.deleteCard(home, id);
      idx.deleteCardFromIndex(db, res.id, home, res.relPath);
      return JSON.stringify({ deleted: res.id, path: res.relPath }, null, 2);
    }
    case "memtree_wake": {
      try {
        idx.syncIndex(home, db, {
          forceFullScan: !watcher.active,
          projectHint: args.project,
          dirtyRelPaths: watcher.drainDirty(),
        });
      } catch {}
      return vault.wakeContext(home, {
        project: args.project,
        cwd: args.cwd,
        budget: args.budget ?? 600,
      });
    }
    case "memtree_scan": {
      const visibility = args.visibility !== undefined ? vault.validateVisibility(args.visibility) : undefined;
      const report = vault.scanRepo(home, String(args.repo_path || ""), {
        project: args.project,
        visibility,
        initProfile: Boolean(args.init_profile),
        apply: Boolean(args.apply),
      });
      if (report.profileCreated || report.profileApplied) {
        const pCard = vault.parseCardMd(path.join(home, "projects", report.project, "PROJECT.md"), home);
        if (pCard) idx.upsertCard(db, pCard, home);
      }
      return JSON.stringify(report, null, 2);
    }
    case "memtree_read": {
      const c = idx.readCardById(home, String(args.id || ""), db, watcher.drainDirty());
      if (!c) throw new Error(`Card not found: ${args.id}`);
      return JSON.stringify(c, null, 2);
    }
    case "memtree_inbox": {
      const author = args.author !== undefined ? String(args.author) : sessionAuthor;
      vault.appendInbox(home, String(args.project || "global"), String(args.text || ""), {
        author,
      });
      return JSON.stringify({ queued: true, project: args.project || "global" });
    }
    case "memtree_dream": {
      const res = vault.runDream(home, { scanRepos: Boolean(args.scan_repos) });
      const synced = idx.syncIndex(home, db, { dirtyRelPaths: watcher.drainDirty() });
      return JSON.stringify({ ...res, synced }, null, 2);
    }
    case "memtree_status":
      return JSON.stringify(
        idx.getStats(home, { db, includePrivate: Boolean(args.include_private), dirtyRelPaths: watcher.drainDirty() }),
        null,
        2
      );
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
