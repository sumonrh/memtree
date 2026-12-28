import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import * as idx from "../src/index";
import * as vault from "../src/vault";

let tmpRoot = "";
let vaultHome = "";

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memtree-test-"));
  vaultHome = path.join(tmpRoot, "vault");
  vault.initVault(vaultHome);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("1. Profile parsing, escaping & JSON-safe lists", () => {
  test("preserves commas, quotes, and pipes in profile fields and escapes Trunk Markdown cells", () => {
    vault.upsertProjectProfile(vaultHome, "alpha-app", {
      purpose: "Fast API | handles auth, billing & reports",
      status: "active",
      visibility: "public",
      milestone: "v1.0",
      stack: ["Node.js", "C, C++", "SQLite"],
      tools: ["Docker, Compose", "GitHub CLI"],
      entryPoints: ["src/index.ts"],
      buildCmd: "bun run build",
      testCmd: "bun test",
      constraints: ["Never commit .env, secrets, or tokens", "Use WAL | no lock stalls"],
      nextStep: "Ship release",
    });

    const parsed = vault.parseProjectProfile(vaultHome, "alpha-app")!;
    expect(parsed.purpose).toBe("Fast API | handles auth, billing & reports");
    expect(parsed.stack).toEqual(["Node.js", "C, C++", "SQLite"]);
    expect(parsed.tools).toEqual(["Docker, Compose", "GitHub CLI"]);
    expect(parsed.constraints).toEqual(["Never commit .env, secrets, or tokens", "Use WAL | no lock stalls"]);

    vault.runDream(vaultHome);
    const trunk = fs.readFileSync(path.join(vaultHome, "MEMORY.md"), "utf8");
    // Pipe in purpose must be escaped so the Markdown table row stays intact
    expect(trunk).toContain("Fast API \\| handles auth, billing & reports");
  });

  test("paused and archived profiles are excluded from default active-only search", () => {
    vault.upsertProjectProfile(vaultHome, "paused-proj", {
      purpose: "Legacy quantum widget",
      status: "paused",
      stack: ["Python"],
    });
    vault.upsertProjectProfile(vaultHome, "active-proj", {
      purpose: "Current quantum widget",
      status: "active",
      stack: ["Rust"],
    });
    idx.rebuildIndex(vaultHome);

    const activeOnly = idx.search(vaultHome, "quantum widget");
    expect(activeOnly.map((h) => h.project)).toEqual(["active-proj"]);

    const withInactive = idx.search(vaultHome, "quantum widget", { includeSuperseded: true });
    expect(withInactive.map((h) => h.project).sort()).toEqual(["active-proj", "paused-proj"]);
  });
});

describe("2. Private-project isolation", () => {
  test("private project never leaks into MEMORY.md trunk, unscoped search, or other projects' wake/wikilinks", () => {
    vault.upsertProjectProfile(vaultHome, "public-app", {
      purpose: "Open source demo tool",
      visibility: "public",
      stack: ["TypeScript"],
    });
    vault.upsertProjectProfile(vaultHome, "private-client-app", {
      purpose: "Internal NDA client portal",
      visibility: "private",
      stack: ["Python"],
    });

    vault.addCard(vaultHome, {
      project: "private-client-app",
      title: "Private Client Spec",
      cardType: "decision",
      body: "Uses nda-codename-zephyr-999.",
    });
    vault.addCard(vaultHome, {
      project: "public-app",
      title: "Public Note",
      cardType: "note",
      body: "References [[Private Client Spec]] accidentally.",
    });

    vault.runDream(vaultHome);
    idx.rebuildIndex(vaultHome);

    // 1. Trunk MEMORY.md must NOT mention private-client-app
    const trunk = fs.readFileSync(path.join(vaultHome, "MEMORY.md"), "utf8");
    expect(trunk).toContain("public-app");
    expect(trunk).not.toContain("private-client-app");
    expect(trunk).not.toContain("Internal NDA");

    // 2. Wake for public-app must NOT mention private-client-app
    const publicWake = vault.wakeContext(vaultHome, { project: "public-app" });
    expect(publicWake).toContain("Open source demo tool");
    expect(publicWake).not.toContain("private-client-app");
    expect(publicWake).not.toContain("Internal NDA");

    // 3. Unscoped search must NOT return private-client-app (nor leak via wikilink from public-app!)
    const unscoped = idx.search(vaultHome, "nda-codename-zephyr-999");
    expect(unscoped.length).toBe(0);

    const viaPublicLink = idx.search(vaultHome, "Public Note", { project: "public-app" });
    expect(viaPublicLink.some((h) => h.project === "private-client-app")).toBe(false);

    // 4. Explicitly scoped wake & search for private-client-app DOES work
    const privateWake = vault.wakeContext(vaultHome, { project: "private-client-app" });
    expect(privateWake).toContain("Internal NDA client portal");

    const scopedSearch = idx.search(vaultHome, "nda-codename-zephyr-999", { project: "private-client-app" });
    const secretHit = scopedSearch.find((h) => h.title === "Private Client Spec");
    expect(secretHit).toBeDefined();
    expect(secretHit!.visibility).toBe("private");
  });

  test("scanning a shared local skill in a private repo never leaks the private project name into another project's wake", () => {
    const pubRepo = path.join(tmpRoot, "PubRepo");
    const privRepo = path.join(tmpRoot, "PrivRepo");
    fs.mkdirSync(path.join(pubRepo, "skills", "shared-skill"), { recursive: true });
    fs.writeFileSync(path.join(pubRepo, "skills", "shared-skill", "SKILL.md"), "# Shared\n", "utf8");
    fs.mkdirSync(path.join(privRepo, "skills", "shared-skill"), { recursive: true });
    fs.writeFileSync(path.join(privRepo, "skills", "shared-skill", "SKILL.md"), "# Shared\n", "utf8");

    vault.scanRepo(vaultHome, pubRepo, { project: "pub-repo", initProfile: true });
    vault.upsertProjectProfile(vaultHome, "priv-repo", { purpose: "Top secret", visibility: "private" });
    vault.scanRepo(vaultHome, privRepo, { project: "priv-repo", apply: true });
    vault.runDream(vaultHome);
    idx.rebuildIndex(vaultHome);

    const pubWake = vault.wakeContext(vaultHome, { project: "pub-repo" });
    expect(pubWake).toContain("**shared-skill**");
    expect(pubWake).not.toContain("priv-repo");
    expect((pubWake.match(/\*\*shared-skill\*\*/g) || []).length).toBe(1);
  });
});

describe("3. Single source of truth for skills & staleness detection", () => {
  test("canonical skill cards map cleanly to projects without duplicating in PROJECT.md or wake", () => {
    vault.upsertProjectProfile(vaultHome, "web-app", {
      purpose: "Customer web portal",
      skills: ["deploy-helper"],
    });
    vault.addCard(vaultHome, {
      project: "skills",
      title: "Deploy Helper",
      cardType: "skill",
      body: "Run smoke checks before deploying.",
      appliesTo: ["web-app"],
      skillPath: "skills/deploy/SKILL.md",
      triggerWhen: "When deploying to production",
      version: "1.4",
      lastVerified: "2025-01-01",
    });
    idx.rebuildIndex(vaultHome);

    const wake = vault.wakeContext(vaultHome, { project: "web-app" });
    // Appears once under Mapped Skills with path, trigger, version, and [STALE]
    const matches = wake.match(/\*\*Deploy Helper\*\*/g) || [];
    expect(matches.length).toBe(1);
    expect(wake).toContain("skills/deploy/SKILL.md");
    expect(wake).toContain("[STALE:");

    // Project-scoped search finds the mapped global skill and marks it stale
    const hits = idx.search(vaultHome, "smoke checks", { project: "web-app" });
    const skillHit = hits.find((h) => h.cardType === "skill");
    expect(skillHit).toBeDefined();
    expect(skillHit!.stale).toBe(true);
    expect(skillHit!.skillPath).toBe("skills/deploy/SKILL.md");
  });
});

describe("4. Portable repo mapping (local_paths.json + repo_name fallback)", () => {
  test("stores absolute paths only in gitignored .index/local_paths.json and resolves across machines via repo_name", () => {
    const fakeRepo = path.join(tmpRoot, "MyAwesomeRepo");
    fs.mkdirSync(fakeRepo, { recursive: true });
    vault.upsertProjectProfile(vaultHome, "awesome", {
      purpose: "Awesome cross-platform app",
      repoPath: fakeRepo,
    });

    // PROJECT.md must NOT contain the absolute OS temp path!
    const rawMd = fs.readFileSync(path.join(vaultHome, "projects", "awesome", "PROJECT.md"), "utf8");
    expect(rawMd).not.toContain(tmpRoot);
    expect(rawMd).toContain('repo_name: "MyAwesomeRepo"');

    // Local map resolves exact path & nested subdirectory
    expect(vault.resolveProjectFromCwd(vaultHome, path.join(fakeRepo, "src", "sub"))).toBe("awesome");

    // Simulate another machine (delete .index/local_paths.json): portable repo_name still resolves!
    fs.rmSync(path.join(vaultHome, ".index", "local_paths.json"), { force: true });
    expect(vault.resolveProjectFromCwd(vaultHome, path.join(tmpRoot, "other-drive", "MyAwesomeRepo"))).toBe("awesome");
  });
});

describe("5. Bidirectional drift detection, wake surfacing, and --apply", () => {
  test("detects added/removed stack & tools, changed build/test commands, surfaces in wake, and applies cleanly", () => {
    const repoDir = path.join(tmpRoot, "drift-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "drift-repo",
        dependencies: { react: "^19.0.0", vite: "^6.0.0" },
        scripts: { build: "vite build", test: "vitest" },
      }),
      "utf8"
    );

    const initScan = vault.scanRepo(vaultHome, repoDir, { project: "drift-repo", initProfile: true });
    expect(initScan.profileCreated).toBe(true);
    expect(initScan.detectedStack).toContain("React");
    expect(initScan.detectedTools).toContain("Vite");

    // Pin human-curated purpose & constraint
    vault.upsertProjectProfile(vaultHome, "drift-repo", {
      purpose: "Human curated purpose that must survive --apply",
      constraints: ["Never drop this constraint"],
    });

    // Now mutate the repo manifest: remove Vite, add Firebase, add a local skill, change test script
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "drift-repo",
        dependencies: { react: "^19.0.0", firebase: "^11.0.0" },
        scripts: { build: "bun build", test: "bun test" },
      }),
      "utf8"
    );
    fs.mkdirSync(path.join(repoDir, "skills", "deploy-skill"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "skills", "deploy-skill", "SKILL.md"), "# Deploy\n", "utf8");

    const driftScan = vault.scanRepo(vaultHome, repoDir, { project: "drift-repo" });
    expect(driftScan.drift.some((d) => d.includes("Tools added: Firebase"))).toBe(true);
    expect(driftScan.drift.some((d) => d.includes("Tools no longer in manifest: Vite"))).toBe(true);
    expect(driftScan.drift.some((d) => d.includes("build_cmd changed"))).toBe(true);
    expect(driftScan.drift.some((d) => d.includes("Local skills added: deploy-skill"))).toBe(true);

    // Drift MUST surface directly in wake!
    const wakeWithDrift = vault.wakeContext(vaultHome, { project: "drift-repo" });
    expect(wakeWithDrift).toContain("## Drift Alerts");
    expect(wakeWithDrift).toContain("Tools added: Firebase");

    // Now run scan --apply: updates manifest fields, clears drift, preserves curated purpose & constraints
    const applied = vault.scanRepo(vaultHome, repoDir, { project: "drift-repo", apply: true });
    expect(applied.profileApplied).toBe(true);

    const updated = vault.parseProjectProfile(vaultHome, "drift-repo")!;
    expect(updated.purpose).toBe("Human curated purpose that must survive --apply");
    expect(updated.constraints).toEqual(["Never drop this constraint"]);
    expect(updated.tools).toContain("Firebase");
    expect(updated.tools).not.toContain("Vite");
    expect(updated.buildCmd).toBe("bun run build");

    const wakeAfterApply = vault.wakeContext(vaultHome, { project: "drift-repo" });
    expect(wakeAfterApply).not.toContain("## Drift Alerts");
  });
});

describe("6. Wake token budget enforcement", () => {
  test("strictly stays within budget by trimming GOAL highlights and excess Trunk rows while keeping active PROJECT.md", () => {
    for (let i = 1; i <= 25; i++) {
      vault.upsertProjectProfile(vaultHome, `proj-${i}`, {
        purpose: `Project number ${i} doing a long description of work across services`,
      });
    }
    for (let j = 1; j <= 8; j++) {
      vault.addCard(vaultHome, {
        project: "proj-1",
        title: `Recent bug fix number ${j} with a fairly descriptive title`,
        cardType: "fix",
        body: "Fixed issue.",
      });
    }
    vault.runDream(vaultHome);

    const budgeted = vault.wakeContext(vaultHome, { project: "proj-1", budget: 250 });
    expect(vault.estimateTokens(budgeted)).toBeLessThanOrEqual(260);
    // Active identity is ALWAYS preserved
    expect(budgeted).toContain("Active Project Identity (proj-1)");
    expect(budgeted).toContain("more projects");
  });
});

describe("7. Superseded filtering, Hebbian links, inbox/dream & MCP stdio", () => {
  test("supersedes hides stale decision and Hebbian co-retrieval strengthens edges", () => {
    const c1 = vault.addCard(vaultHome, {
      project: "core",
      title: "Cache Choice v1",
      cardType: "decision",
      body: "Use Memcached for session caching.",
    });
    vault.addCard(vaultHome, {
      project: "core",
      title: "Cache Choice v2",
      cardType: "decision",
      body: "Use Redis for session caching.",
      supersedes: c1.id,
    });
    vault.addCard(vaultHome, {
      project: "core",
      title: "Session TTL",
      cardType: "note",
      body: "Session caching expires after 24h.",
    });
    vault.appendInbox(vaultHome, "core", "Captured inbox note about caching metrics.");
    const dr = vault.runDream(vaultHome);
    expect(dr.digested).toBe(1);
    idx.rebuildIndex(vaultHome);

    const hits = idx.search(vaultHome, "session caching", { project: "core" });
    expect(hits.some((h) => h.title === "Cache Choice v1")).toBe(false);
    expect(hits.some((h) => h.title === "Cache Choice v2")).toBe(true);

    // Co-retrieval should have created Hebbian edges
    const stats = idx.getStats(vaultHome);
    expect(stats.hebbianEdges).toBeGreaterThan(0);
    expect(stats.supersededCards).toBe(1);
  });

  test("MCP server handles initialize, tools/list, memtree_profile, and memtree_wake", async () => {
    const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
    const child = spawn("bun", ["run", cliPath, "--home", vaultHome, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map<number, (v: any) => void>();
    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      } catch {}
    });

    const call = (id: number, method: string, params: any = {}) =>
      new Promise<any>((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const init = await call(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.result.serverInfo.version).toBe("0.3.0");

    const tools = await call(2, "tools/list");
    expect(tools.result.tools.length).toBe(9);

    await call(3, "tools/call", {
      name: "memtree_profile",
      arguments: { project: "mcp-demo", purpose: "MCP test project", visibility: "private" },
    });

    const wake = await call(4, "tools/call", {
      name: "memtree_wake",
      arguments: { project: "mcp-demo", budget: 400 },
    });
    expect(wake.result.content[0].text).toContain("MCP test project");
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stdin.end();
    await exited;
  });

  test("Antigravity thin wake-hook delegates to memtree binary cleanly and guards repeat calls", () => {
    const distBin = path.resolve(import.meta.dir, "..", "dist", "memtree.exe");
    if (!fs.existsSync(distBin)) return; // skip if binary not built yet

    const hookScript = path.resolve(import.meta.dir, "..", "antigravity-plugin", "scripts", "wake-hook.mjs");
    const repoDir = path.join(tmpRoot, "HookProject");
    fs.mkdirSync(repoDir, { recursive: true });
    vault.upsertProjectProfile(vaultHome, "hook-project", {
      purpose: "Hook test identity",
      repoPath: repoDir,
    });
    vault.runDream(vaultHome);

    const payload = JSON.stringify({
      conversationId: "conv-hook-1",
      workspacePaths: [repoDir],
      invocationNum: 1,
    });
    const env = { ...process.env, MEMTREE_HOME: vaultHome, MEMTREE_BIN: distBin };
    const r1 = spawnSync("node", [hookScript], { input: payload, encoding: "utf8", env });
    expect(r1.status).toBe(0);
    const out1 = JSON.parse(r1.stdout.trim());
    expect(out1.injectSteps[0].ephemeralMessage).toContain("Hook test identity");

    // Second invocation for same conversation must emit {}
    const r2 = spawnSync("node", [hookScript], { input: payload, encoding: "utf8", env });
    expect(r2.stdout.trim()).toBe("{}");
  });
});
