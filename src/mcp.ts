import path from "node:path";
import readline from "node:readline";
import * as idx from "./index";
import * as vault from "./vault";

const VERSION = "0.3.0";

const TOOLS = [
  {
    name: "memtree_search",
    description:
      "Fast (<15ms) token-budgeted search across MemTree using SQLite FTS5 BM25 + Hebbian/wikilink associative expansion. Respects visibility isolation (hides private projects in unscoped search unless include_private=true) and filters out superseded/paused/archived entries by default.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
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
      "Create or partially update a pinned project identity profile (projects/<project>/PROJECT.md). Machine-local repo_path is stored in gitignored .index/local_paths.json so PROJECT.md stays portable across OSes. Never overwritten by memtree_dream.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project branch name" },
        purpose: { type: "string", description: "One-line project purpose" },
        status: { type: "string", enum: ["active", "paused", "archived"] },
        visibility: { type: "string", enum: ["public", "private"], description: "Private projects are excluded from MEMORY.md trunk and unscoped search" },
        milestone: { type: "string", description: "Current milestone" },
        repo_path: { type: "string", description: "Local repository path (stored machine-locally; portable repo_name saved in PROJECT.md)" },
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
      "Save a clean Markdown memory card (decision, fix, goal, note, or canonical skill in skills/). Skill cards support applies_to, path, trigger, version, and last_verified.",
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
      },
      required: ["project", "title", "body"],
    },
  },
  {
    name: "memtree_wake",
    description:
      "Token-budgeted, identity-first wake-up context: USER.md + MEMORY.md trunk (public projects only) + pinned PROJECT.md + Drift Alerts + Mapped Canonical Skills + GOAL.md highlights.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Optional active project branch" },
        cwd: { type: "string", description: "Optional working directory to auto-resolve project branch" },
        budget: { type: "integer", description: "Max token budget (default 600)" },
      },
    },
  },
  {
    name: "memtree_scan",
    description:
      "Zero-ML bidirectional manifest & git HEAD scanner (<20ms). Detects added/removed stack, tools, commands, local skills, and moved git HEAD; persists drift for wake; optionally bootstraps (init_profile) or updates manifest-derived fields (apply).",
    inputSchema: {
      type: "object",
      properties: {
        repo_path: { type: "string", description: "Path to the local repository" },
        project: { type: "string", description: "Optional project branch slug" },
        init_profile: { type: "boolean", description: "Create PROJECT.md if missing (default false)" },
        apply: { type: "boolean", description: "Apply detected manifest/git changes to PROJECT.md while preserving curated fields (default false)" },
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
      },
      required: ["project", "text"],
    },
  },
  {
    name: "memtree_dream",
    description:
      "Run Dreams consolidation: digest inbox queue, refresh MEMORY.md (excluding private projects) & GOAL.md (preserving PROJECT.md), optionally scan repos for drift, and rebuild SQLite FTS5 index.",
    inputSchema: {
      type: "object",
      properties: {
        scan_repos: { type: "boolean", description: "Scan all locally-mapped repos for manifest & git drift (default false)" },
      },
    },
  },
  {
    name: "memtree_status",
    description: "Show MemTree stats: active/superseded cards, profiles, private profiles, skills, Hebbian edges, project branches, and disk usage.",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function serveStdio(home: string): Promise<void> {
  vault.initVault(home);
  const db = idx.openDb(home);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const send = (obj: unknown) => {
    process.stdout.write(JSON.stringify(obj) + "\n");
  };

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
        const text = dispatch(home, db, params.name, params.arguments || {});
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
  db.close();
}

function dispatch(home: string, db: any, name: string, args: any): string {
  switch (name) {
    case "memtree_search": {
      const hits = idx.search(home, String(args.query || ""), {
        project: args.project,
        limit: args.limit ?? 6,
        tokenBudget: args.budget ?? 400,
        includeSuperseded: Boolean(args.include_superseded),
        includePrivate: Boolean(args.include_private),
        db,
      });
      return JSON.stringify(hits, null, 2);
    }
    case "memtree_profile": {
      const proj = String(args.project || "");
      if (!proj) throw new Error("Missing project");
      const prof = vault.upsertProjectProfile(home, proj, {
        purpose: args.purpose,
        status: args.status,
        visibility: args.visibility,
        milestone: args.milestone,
        repoPath: args.repo_path,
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
      if (pCard) idx.upsertCard(db, pCard);
      return JSON.stringify({ saved: `projects/${prof.project}/PROJECT.md`, profile: prof }, null, 2);
    }
    case "memtree_add": {
      const card = vault.addCard(home, {
        project: String(args.project || "global"),
        title: String(args.title || "Untitled"),
        cardType: String(args.type || "note"),
        body: String(args.body || ""),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        visibility: args.visibility,
        supersedes: args.supersedes ? String(args.supersedes) : null,
        appliesTo: Array.isArray(args.applies_to) ? args.applies_to.map(String) : [],
        skillPath: args.path ? String(args.path) : null,
        triggerWhen: args.trigger ? String(args.trigger) : null,
        version: args.version ? String(args.version) : null,
        lastVerified: args.last_verified ? String(args.last_verified) : null,
      });
      idx.upsertCard(db, card);
      return JSON.stringify({ saved: card.id, path: card.relPath }, null, 2);
    }
    case "memtree_wake":
      return vault.wakeContext(home, {
        project: args.project,
        cwd: args.cwd,
        budget: args.budget ?? 600,
      });
    case "memtree_scan": {
      const report = vault.scanRepo(home, String(args.repo_path || ""), {
        project: args.project,
        initProfile: Boolean(args.init_profile),
        apply: Boolean(args.apply),
      });
      if (report.profileCreated || report.profileApplied) {
        const pCard = vault.parseCardMd(path.join(home, "projects", report.project, "PROJECT.md"), home);
        if (pCard) idx.upsertCard(db, pCard);
      }
      return JSON.stringify(report, null, 2);
    }
    case "memtree_read": {
      const c = idx.readCardById(home, String(args.id || ""));
      if (!c) throw new Error(`Card not found: ${args.id}`);
      return JSON.stringify(c, null, 2);
    }
    case "memtree_inbox":
      vault.appendInbox(home, String(args.project || "global"), String(args.text || ""));
      return JSON.stringify({ queued: true, project: args.project || "global" });
    case "memtree_dream": {
      const res = vault.runDream(home, { scanRepos: Boolean(args.scan_repos) });
      const indexed = idx.rebuildIndex(home);
      return JSON.stringify({ ...res, indexedCards: indexed }, null, 2);
    }
    case "memtree_status":
      return JSON.stringify(idx.getStats(home), null, 2);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
