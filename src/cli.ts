import path from "node:path";
import * as idx from "./index";
import * as mcp from "./mcp";
import * as vault from "./vault";

const VERSION = "0.3.0";

const VALUE_FLAGS = new Set([
  "--home",
  "--project",
  "--title",
  "--body",
  "--type",
  "--tags",
  "--supersedes",
  "--limit",
  "--budget",
  "--cwd",
  "--applies-to",
  "--path",
  "--trigger",
  "--version",
  "--verified",
  "--purpose",
  "--status",
  "--visibility",
  "--milestone",
  "--repo-path",
  "--repo-remote",
  "--stack",
  "--tools",
  "--entry-points",
  "--build-cmd",
  "--test-cmd",
  "--constraints",
  "--next-step",
  "--skill",
  "--skills",
  "--notes",
  "--author",
]);

function flagVal(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === name) return args[i + 1];
  }
  return undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function splitList(val: string | undefined): string[] | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
    } catch {}
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; ) {
    if (VALUE_FLAGS.has(args[i])) {
      i += 2;
    } else if (args[i].startsWith("--")) {
      i += 1;
    } else {
      out.push(args[i]);
      i += 1;
    }
  }
  return out;
}

function printHelp(): void {
  console.log(`memtree ${VERSION} — Bio-inspired lightweight local AI memory & project registry

USAGE:
  memtree [--home <dir>] <command> [options]

COMMANDS:
  init                                    Initialize Markdown vault & SQLite FTS5 index
  profile --project <p> [--purpose ...] [--status active|paused|archived]
          [--visibility public|private] [--milestone ...] [--repo-path <dir>] [--repo-remote <url>]
          [--stack a,b] [--tools a,b] [--entry-points a,b] [--build-cmd "..."]
          [--test-cmd "..."] [--constraints "a;b"] [--skills s1,s2] [--skill <name>]
          [--next-step "..."] [--verified YYYY-MM-DD] [--allow-secrets]
  add --project <p> --title <t> --body <b> [--type decision|fix|goal|note|skill]
      [--visibility public|private] [--tags a,b] [--supersedes <id>]
      [--applies-to p1,p2] [--path <p>] [--trigger "..."] [--version <v>]
      [--verified YYYY-MM-DD] [--author <name>] [--allow-secrets]
  edit <id> [--title <t>] [--body <b>] [--type <type>] [--status active|paused|archived|superseded]
       [--visibility public|private] [--tags a,b] [--applies-to p1,p2] [--path <p>]
       [--trigger "..."] [--version <v>] [--verified YYYY-MM-DD] [--author <name>] [--allow-secrets]
  delete <id>                             Delete a memory card from disk and index
  search <query> [--project <p>] [--limit 6] [--budget 400] [--include-superseded] [--include-private] [--refresh] [--json]
  wake [--project <p> | --cwd <dir>] [--budget 600]
                                          Token-budgeted identity-first wake-up
  scan <repo-dir> [--project <p>] [--visibility public|private] [--init-profile] [--apply] [--json]
                                          Bidirectional manifest & git HEAD drift scan / bootstrap / apply
  read <id>                               Read full Markdown card by ID
  inbox --project <p> [--author <name>] [--allow-secrets] <text>
                                          <1ms non-blocking capture to inbox/queue.jsonl
  dream [--scan]                          Digest inbox, refresh MEMORY.md/GOAL.md (preserves PROJECT.md), rebuild index
  index                                   Rebuild local SQLite FTS5 index from Markdown files
  status                                  Show vault statistics & disk usage
  import-mempalace <export-dir>           Import a \`mempalace export\` directory into MemTree
  rules                                   Print universal AGENTS.md / CLAUDE.md rules block
  mcp                                     Start JSON-RPC 2.0 MCP stdio server`);
}

function printRules(home: string): void {
  const h = home.replace(/\\/g, "/");
  console.log(`## MemTree Shared Inter-Project Memory (Antigravity / OpenCode / Claude Code / Codex)

Memory vault: \`${h}\` (Git-synced Markdown; local \`.index/\` is gitignored).

1. **Identity-First Recall:** At session start or before guessing prior decisions, call \`memtree_wake\` (with \`cwd\` or \`project\`) or \`memtree_search\`. Check \`PROJECT.md\` for canonical stack, tools, mapped skills, build/test commands, hard constraints, and any drift alerts.
2. **Maintain Pinned Profiles & Skills:** Keep \`projects/<repo>/PROJECT.md\` current with \`memtree_profile\` (mark sensitive repos \`visibility: private\` so they never leak into the shared Trunk or unscoped search). Check/apply manifest drift with \`memtree_scan\`. Register canonical skills in \`skills/\` with \`applies_to\`, \`path\`, \`trigger\`, and \`last_verified\`.
3. **Active Memory (Lasting Value Only):** Save architectural decisions and non-obvious bug fixes via \`memtree_add\` with \`[[wikilinks]]\`; pass \`supersedes\` when replacing an old decision so stale facts stop surfacing. Use \`memtree_edit\` / \`memtree_delete\` to correct or remove bad notes.`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0) {
    printHelp();
    return;
  }

  const home = flagVal(rawArgs, "--home") || vault.defaultHome();

  let cmdIdx = -1;
  for (let i = 0; i < rawArgs.length; ) {
    if (rawArgs[i] === "--home") {
      i += 2;
      continue;
    }
    if (!rawArgs[i].startsWith("-")) {
      cmdIdx = i;
      break;
    }
    i++;
  }
  const preFlags = cmdIdx === -1 ? rawArgs : rawArgs.slice(0, cmdIdx);
  if (hasFlag(preFlags, "--version") || hasFlag(preFlags, "-V")) {
    console.log(`memtree ${VERSION}`);
    return;
  }
  if (cmdIdx === -1 || hasFlag(preFlags, "--help") || hasFlag(preFlags, "-h")) {
    printHelp();
    return;
  }

  const cmd = rawArgs[cmdIdx];
  const sub = rawArgs.slice(cmdIdx + 1);

  switch (cmd) {
    case "init": {
      vault.initVault(home);
      const count = idx.rebuildIndex(home);
      console.log(`Initialized MemTree vault at ${home} (${count} cards indexed)`);
      break;
    }
    case "profile": {
      const project = flagVal(sub, "--project") || positionals(sub)[0];
      if (!project) throw new Error("Missing --project <name>");
      const statusRaw = flagVal(sub, "--status");
      const status = statusRaw !== undefined ? vault.validateProjectStatus(statusRaw) : undefined;
      const visRaw = flagVal(sub, "--visibility");
      const visibility = visRaw !== undefined ? vault.validateVisibility(visRaw) : undefined;
      const constraintsRaw = flagVal(sub, "--constraints");
      const constraints =
        constraintsRaw !== undefined
          ? constraintsRaw
              .split(";")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

      const prof = vault.upsertProjectProfile(home, project, {
        purpose: flagVal(sub, "--purpose"),
        status,
        visibility,
        milestone: flagVal(sub, "--milestone"),
        repoPath: flagVal(sub, "--repo-path"),
        repoRemote: flagVal(sub, "--repo-remote"),
        stack: splitList(flagVal(sub, "--stack")),
        tools: splitList(flagVal(sub, "--tools")),
        entryPoints: splitList(flagVal(sub, "--entry-points")),
        buildCmd: flagVal(sub, "--build-cmd"),
        testCmd: flagVal(sub, "--test-cmd"),
        constraints,
        skills: splitList(flagVal(sub, "--skills")),
        addSkill: flagVal(sub, "--skill"),
        nextStep: flagVal(sub, "--next-step"),
        lastVerified: flagVal(sub, "--verified"),
        notes: flagVal(sub, "--notes"),
        allowSecrets: hasFlag(sub, "--allow-secrets"),
      });
      const db = idx.openDb(home);
      const pCard = vault.parseCardMd(path.join(home, "projects", prof.project, "PROJECT.md"), home);
      if (pCard) idx.upsertCard(db, pCard, home);
      db.close();
      console.log(`Saved pinned profile -> projects/${prof.project}/PROJECT.md (${prof.status}, ${prof.visibility})`);
      break;
    }
    case "add": {
      const project = flagVal(sub, "--project") || "global";
      const title = flagVal(sub, "--title");
      const body = flagVal(sub, "--body");
      if (!title || !body) throw new Error("Missing --title or --body");
      const cardType = flagVal(sub, "--type") || "note";
      const visRaw = flagVal(sub, "--visibility");
      const visibility = visRaw !== undefined ? vault.validateVisibility(visRaw) : undefined;
      const tags = splitList(flagVal(sub, "--tags")) || [];
      const appliesTo = splitList(flagVal(sub, "--applies-to")) || [];
      const supersedes = flagVal(sub, "--supersedes") || null;
      const card = vault.addCard(home, {
        project,
        title,
        cardType,
        body,
        tags,
        visibility,
        supersedes,
        appliesTo,
        skillPath: flagVal(sub, "--path") || null,
        triggerWhen: flagVal(sub, "--trigger") || null,
        version: flagVal(sub, "--version") || null,
        lastVerified: flagVal(sub, "--verified") || null,
        author: flagVal(sub, "--author"),
        allowSecrets: hasFlag(sub, "--allow-secrets"),
      });
      const db = idx.openDb(home);
      idx.upsertCard(db, card, home);
      db.close();
      console.log(`Saved [${card.id}] -> ${card.relPath}`);
      if (card.supersededMissing && supersedes) {
        console.error(`memtree warning: superseded card ID "${supersedes}" was not found.`);
      }
      break;
    }
    case "edit": {
      const id = positionals(sub)[0];
      if (!id) throw new Error("Missing card id. Usage: memtree edit <id> [options]");
      const visRaw = flagVal(sub, "--visibility");
      const visibility = visRaw !== undefined ? vault.validateVisibility(visRaw) : undefined;
      const statusRaw = flagVal(sub, "--status");
      const status = statusRaw !== undefined ? vault.validateCardStatus(statusRaw) : undefined;
      const updated = vault.editCard(home, id, {
        title: flagVal(sub, "--title"),
        body: flagVal(sub, "--body"),
        cardType: flagVal(sub, "--type"),
        status,
        visibility,
        tags: splitList(flagVal(sub, "--tags")),
        appliesTo: splitList(flagVal(sub, "--applies-to")),
        skillPath: flagVal(sub, "--path"),
        triggerWhen: flagVal(sub, "--trigger"),
        version: flagVal(sub, "--version"),
        lastVerified: flagVal(sub, "--verified"),
        author: flagVal(sub, "--author"),
        allowSecrets: hasFlag(sub, "--allow-secrets"),
      });
      const db = idx.openDb(home);
      idx.upsertCard(db, updated, home);
      db.close();
      console.log(`Updated [${updated.id}] -> ${updated.relPath}`);
      break;
    }
    case "delete": {
      const id = positionals(sub)[0];
      if (!id) throw new Error("Missing card id. Usage: memtree delete <id>");
      const res = vault.deleteCard(home, id);
      const db = idx.openDb(home);
      idx.deleteCardFromIndex(db, res.id, home, res.relPath);
      db.close();
      console.log(`Deleted [${res.id}] (${res.relPath})`);
      break;
    }
    case "search": {
      const query = positionals(sub).join(" ").trim();
      if (!query) throw new Error('Usage: memtree search "<query>"');
      const project = flagVal(sub, "--project");
      const limit = Number.parseInt(flagVal(sub, "--limit") || "6", 10);
      const budget = Number.parseInt(flagVal(sub, "--budget") || "400", 10);
      const includeSuperseded = hasFlag(sub, "--include-superseded");
      const includePrivate = hasFlag(sub, "--include-private");
      const refresh = hasFlag(sub, "--refresh");
      const t0 = performance.now();
      const hits = idx.search(home, query, {
        project,
        limit,
        tokenBudget: budget,
        includeSuperseded,
        includePrivate,
        refresh,
      });
      const ms = performance.now() - t0;
      if (hasFlag(sub, "--json")) {
        console.log(JSON.stringify(hits, null, 2));
      } else {
        console.log(`MemTree Search (${hits.length} hits in ${ms.toFixed(2)} ms, budget ${budget} tokens):`);
        hits.forEach((h, i) => {
          const staleTag = h.stale ? " [STALE]" : "";
          const privTag = h.visibility === "private" ? " [PRIVATE]" : "";
          const skillMeta = h.skillPath ? ` | path: ${h.skillPath}` : "";
          const authorMeta = h.author ? ` | by: ${h.author}` : "";
          console.log(
            `  ${i + 1}. [${h.project} / ${h.cardType}] ${h.title}${privTag}${staleTag} (id: ${h.id}, via: ${h.via}, score: ${h.score.toFixed(2)}${skillMeta}${authorMeta})\n     ${h.snippet}`
          );
        });
        if (hits.length === 0 && !refresh && idx.getIndexedFileCount(home) > 500) {
          console.log(
            "  Hint: large vault (>500 files) — if you edited Markdown files by hand, re-run with `--refresh` or run `memtree index`."
          );
        }
      }
      break;
    }
    case "wake": {
      const budget = Number.parseInt(flagVal(sub, "--budget") || "600", 10);
      const project = flagVal(sub, "--project");
      const cwd = flagVal(sub, "--cwd");
      // When scoped to a project/cwd, stat only the active project (+ skills/PROJECT.md/dir_stamps/git)
      // so 5,000-card wake stays fast while still catching hand-superseded/edited cards in the active project!
      try {
        const resolvedProj = project
          ? vault.slugify(project)
          : cwd
            ? vault.resolveProjectFromCwd(home, cwd)
            : null;
        if (resolvedProj) {
          idx.syncIndex(home, undefined, { statProject: resolvedProj, projectHint: resolvedProj });
        } else {
          idx.syncIndex(home, undefined, { forceFullScan: true });
        }
      } catch {}
      process.stdout.write(
        vault.wakeContext(home, {
          project,
          cwd,
          budget,
        })
      );
      break;
    }
    case "scan": {
      const repoDir = positionals(sub)[0] || process.cwd();
      const project = flagVal(sub, "--project");
      const initProfile = hasFlag(sub, "--init-profile");
      const apply = hasFlag(sub, "--apply");
      const visRaw = flagVal(sub, "--visibility");
      const visibility = visRaw !== undefined ? vault.validateVisibility(visRaw) : undefined;
      const report = vault.scanRepo(home, repoDir, { project, initProfile, apply, visibility });
      if (report.profileCreated || report.profileApplied) {
        const db = idx.openDb(home);
        const pCard = vault.parseCardMd(path.join(home, "projects", report.project, "PROJECT.md"), home);
        if (pCard) idx.upsertCard(db, pCard, home);
        db.close();
      }
      if (hasFlag(sub, "--json")) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`Scan [${report.project}] @ ${report.repoPath}`);
        console.log(`  Stack:  ${report.detectedStack.join(", ") || "(none)"}`);
        console.log(`  Tools:  ${report.detectedTools.join(", ") || "(none)"}`);
        console.log(`  Build:  ${report.detectedBuildCmd || "n/a"} | Test: ${report.detectedTestCmd || "n/a"}`);
        console.log(`  Git:    ${report.gitHead || "(not a git repo)"}${report.gitRemote ? ` (${report.gitRemote})` : ""}`);
        if (report.detectedSkills.length > 0) {
          console.log(`  Skills: ${report.detectedSkills.map((s) => `${s.name} (${s.path})`).join(", ")}`);
        }
        if (report.profileCreated) {
          console.log(`  Profile: Bootstrapped projects/${report.project}/PROJECT.md`);
        } else if (report.profileApplied) {
          console.log(`  Profile: Applied manifest updates to projects/${report.project}/PROJECT.md`);
        } else if (!report.profileExists) {
          console.log(`  Profile: None yet (re-run with --init-profile to create PROJECT.md)`);
        } else if (report.drift.length > 0) {
          console.log(`  DRIFT ALERTS (saved for wake; re-run with --apply to update):`);
          for (const d of report.drift) console.log(`    - ${d}`);
        } else {
          console.log(`  Drift:  None (in sync with PROJECT.md)`);
        }
      }
      break;
    }
    case "read": {
      const id = positionals(sub)[0];
      if (!id) throw new Error("Missing card id");
      const c = idx.readCardById(home, id);
      if (!c) throw new Error(`Card not found: ${id}`);
      const authorLine = c.author ? ` | author: ${c.author}` : "";
      console.log(`# ${c.title} (${c.project} / ${c.cardType}${authorLine})\n\n${c.body}`);
      break;
    }
    case "inbox": {
      const project = flagVal(sub, "--project") || "global";
      const text = positionals(sub).join(" ").trim();
      if (!text) throw new Error('Usage: memtree inbox --project <p> "<text>"');
      vault.appendInbox(home, project, text, {
        author: flagVal(sub, "--author"),
        allowSecrets: hasFlag(sub, "--allow-secrets"),
      });
      console.log(`Queued into inbox (${project})`);
      break;
    }
    case "dream": {
      const t0 = performance.now();
      const scanRepos = hasFlag(sub, "--scan");
      const fullReindex = hasFlag(sub, "--reindex");
      const res = vault.runDream(home, { scanRepos });
      let indexedSummary: string;
      if (fullReindex) {
        const indexed = idx.rebuildIndex(home);
        indexedSummary = `rebuilt ${indexed} cards`;
      } else {
        const synced = idx.syncIndex(home);
        indexedSummary = `synced +${synced.addedOrUpdated}/-${synced.deleted} cards`;
      }
      console.log(
        `Dreams complete in ${(performance.now() - t0).toFixed(1)} ms: digested ${res.digested} inbox items, refreshed ${res.projectsRefreshed} projects, ${indexedSummary}.`
      );
      if (res.driftAlerts.length > 0) {
        console.log("Drift alerts detected (surfaced on next wake):");
        for (const a of res.driftAlerts) {
          for (const d of a.drift) console.log(`  [${a.project}] ${d}`);
        }
      }
      break;
    }
    case "index": {
      const t0 = performance.now();
      const count = idx.rebuildIndex(home);
      console.log(`Indexed ${count} cards in ${(performance.now() - t0).toFixed(1)} ms.`);
      break;
    }
    case "status": {
      const includePrivate = hasFlag(sub, "--include-private");
      const s = idx.getStats(home, { includePrivate });
      console.log(
        `MemTree Status — ${home} (${s.activeCards} active, ${s.profiles} profiles [${s.privateProfiles} private], ${s.skills} skills, ${s.supersededCards} superseded, ${s.hebbianEdges} edges)`
      );
      console.log(
        `Disk: ${(s.markdownBytes / 1048576).toFixed(2)} MB Markdown | ${(s.indexBytes / 1048576).toFixed(2)} MB SQLite FTS5 cache`
      );
      for (const p of s.projects) {
        const tag = p.visibility === "private" ? " [private]" : "";
        console.log(`  BRANCH: ${p.project.padEnd(20)} ${p.count} cards${tag}`);
      }
      break;
    }
    case "import-mempalace": {
      const dir = positionals(sub)[0];
      if (!dir) throw new Error("Missing mempalace export directory");
      const t0 = performance.now();
      const imp = vault.importMempalaceExport(home, dir);
      const dr = vault.runDream(home);
      const indexed = idx.rebuildIndex(home);
      console.log(
        `Imported ${imp.imported} unique cards (dropped ${imp.deduplicated} exact duplicates) across ${dr.projectsRefreshed} projects and indexed ${indexed} cards in ${((performance.now() - t0) / 1000).toFixed(2)} s.`
      );
      break;
    }
    case "rules":
      printRules(home);
      break;
    case "mcp":
      await mcp.serveStdio(home);
      break;
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch((err) => {
  console.error(`memtree error: ${err?.message || err}`);
  process.exit(1);
});
