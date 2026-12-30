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
    expect(tools.result.tools.length).toBe(11);

    // Invalid visibility ("Private" typo) must be rejected over MCP!
    const badVis = await call(3, "tools/call", {
      name: "memtree_profile",
      arguments: { project: "mcp-demo", purpose: "MCP test project", visibility: "Private" },
    });
    expect(badVis.result.isError).toBe(true);
    expect(badVis.result.content[0].text).toContain("Invalid visibility");

    await call(4, "tools/call", {
      name: "memtree_profile",
      arguments: { project: "mcp-demo", purpose: "MCP test project", visibility: "private" },
    });

    const wake = await call(5, "tools/call", {
      name: "memtree_wake",
      arguments: { project: "mcp-demo", budget: 400 },
    });
    expect(wake.result.content[0].text).toContain("MCP test project");

    // Add, edit, and delete card over MCP + automatic author tracking from clientInfo.name
    const added = await call(6, "tools/call", {
      name: "memtree_add",
      arguments: { project: "mcp-demo", title: "MCP Note", body: "Initial MCP body." },
    });
    const addedPayload = JSON.parse(added.result.content[0].text);
    expect(addedPayload.author).toBe("test");

    const edited = await call(7, "tools/call", {
      name: "memtree_edit",
      arguments: { id: addedPayload.saved, body: "Updated MCP body." },
    });
    expect(edited.result.isError).toBeUndefined();
    const readAfterEdit = await call(8, "tools/call", {
      name: "memtree_read",
      arguments: { id: addedPayload.saved },
    });
    expect(JSON.parse(readAfterEdit.result.content[0].text).body.trim()).toBe("Updated MCP body.");

    const deleted = await call(9, "tools/call", {
      name: "memtree_delete",
      arguments: { id: addedPayload.saved },
    });
    expect(JSON.parse(deleted.result.content[0].text).deleted).toBe(addedPayload.saved);
    const readAfterDelete = await call(10, "tools/call", {
      name: "memtree_read",
      arguments: { id: addedPayload.saved },
    });
    expect(readAfterDelete.result.isError).toBe(true);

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

describe("8. Retroactive privacy & fail-closed visibility validation", () => {
  test("making an existing project private immediately hides its pre-existing cards and scan-created skill cards", () => {
    const repoDir = path.join(tmpRoot, "secret-proj");
    fs.mkdirSync(path.join(repoDir, "skills", "billing-secret"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "skills", "billing-secret", "SKILL.md"), "# Secret Skill\n", "utf8");

    // README order: scan --init-profile FIRST, add cards, THEN set visibility: private
    vault.scanRepo(vaultHome, repoDir, { project: "secret-proj", initProfile: true });
    vault.addCard(vaultHome, {
      project: "secret-proj",
      title: "Secret Architecture",
      cardType: "decision",
      body: "Uses classified-omega-protocol for internal sync.",
    });

    // Initially visible in unscoped search
    expect(idx.search(vaultHome, "classified-omega-protocol").length).toBe(1);
    expect(idx.search(vaultHome, "billing-secret").length).toBeGreaterThan(0);

    // Now mark project private (without running dream or rebuildIndex!)
    vault.upsertProjectProfile(vaultHome, "secret-proj", { visibility: "private" });

    // Both existing cards AND scan-created local skill cards must immediately disappear from unscoped search & MEMORY.md!
    expect(idx.search(vaultHome, "classified-omega-protocol").length).toBe(0);
    expect(idx.search(vaultHome, "billing-secret").length).toBe(0);
    expect(idx.search(vaultHome, "secret-proj").length).toBe(0);

    const trunk = fs.readFileSync(path.join(vaultHome, "MEMORY.md"), "utf8");
    expect(trunk).not.toContain("secret-proj");

    // Scoped search for secret-proj still works and marks the hit private
    const scoped = idx.search(vaultHome, "classified-omega-protocol", { project: "secret-proj" });
    const archHit = scoped.find((h) => h.title === "Secret Architecture");
    expect(archHit).toBeDefined();
    expect(archHit!.visibility).toBe("private");
  });

  test("rejects invalid visibility values and fails closed to private when malformed on disk", () => {
    expect(() =>
      vault.upsertProjectProfile(vaultHome, "bad-vis", { visibility: "Private" as any })
    ).toThrow(/Invalid visibility/);

    expect(() =>
      vault.addCard(vaultHome, { project: "bad-vis", title: "T", body: "Body", visibility: "internal" as any })
    ).toThrow(/Invalid visibility/);

    // Simulate malformed visibility written directly to Markdown on disk
    vault.upsertProjectProfile(vaultHome, "hand-edited", { purpose: "Confidential roadmap" });
    const profPath = path.join(vaultHome, "projects", "hand-edited", "PROJECT.md");
    fs.writeFileSync(
      profPath,
      fs.readFileSync(profPath, "utf8").replace("visibility: public", "visibility: Private"),
      "utf8"
    );

    const parsed = vault.parseProjectProfile(vaultHome, "hand-edited")!;
    expect(parsed.visibility).toBe("private");
    expect(idx.search(vaultHome, "Confidential roadmap").length).toBe(0);
  });
});

describe("9. Data safety: collision-free IDs, atomic inbox, preserved PROJECT.md sections", () => {
  test("inbox notes with identical first 64 chars never overwrite each other during dream", () => {
    const prefix = "Shared prefix that is definitely longer than sixty-four characters!! ";
    vault.appendInbox(vaultHome, "notes-proj", `${prefix}Variant Alpha details.`);
    vault.appendInbox(vaultHome, "notes-proj", `${prefix}Variant Beta details.`);
    vault.appendInbox(vaultHome, "notes-proj", `${prefix}Variant Gamma details.`);

    const res = vault.runDream(vaultHome);
    expect(res.digested).toBe(3);

    const projDir = path.join(vaultHome, "projects", "notes-proj");
    const cardFiles = fs
      .readdirSync(projDir)
      .filter((f) => f.endsWith(".md") && f !== "PROJECT.md" && f !== "GOAL.md");
    expect(cardFiles.length).toBe(3);

    const bodies = cardFiles.map((f) => fs.readFileSync(path.join(projDir, f), "utf8")).join("\n");
    expect(bodies).toContain("Variant Alpha");
    expect(bodies).toContain("Variant Beta");
    expect(bodies).toContain("Variant Gamma");
  });

  test("preserves hand-written ## sections inside or after Notes in PROJECT.md across profile updates", () => {
    vault.upsertProjectProfile(vaultHome, "custom-doc", {
      purpose: "Custom docs test",
      notes: "Initial note line.",
    });
    const profPath = path.join(vaultHome, "projects", "custom-doc", "PROJECT.md");
    fs.appendFileSync(
      profPath,
      "\n## Architecture\nEvent-driven pipeline with strict ordering.\n\n## Runbook\n- Run `./deploy.sh`.\n",
      "utf8"
    );

    // Update profile metadata
    vault.upsertProjectProfile(vaultHome, "custom-doc", { milestone: "v2.0", nextStep: "Release" });

    const after = fs.readFileSync(profPath, "utf8");
    expect(after).toContain("Initial note line.");
    expect(after).toContain("## Architecture");
    expect(after).toContain("Event-driven pipeline with strict ordering.");
    expect(after).toContain("## Runbook");
    expect(after).toContain("Run `./deploy.sh`.");
  });

  test("recovers leftover atomic processing inbox files during dream", () => {
    const tmpInbox = path.join(vaultHome, "inbox", "processing-12345-abcd.jsonl.tmp");
    fs.writeFileSync(
      tmpInbox,
      JSON.stringify({ ts: vault.nowSecs(), project: "recover", text: "Recovered note from interrupted dream run." }) +
        "\n",
      "utf8"
    );
    const res = vault.runDream(vaultHome);
    expect(res.digested).toBe(1);
    expect(fs.existsSync(tmpInbox)).toBe(false);
    expect(idx.search(vaultHome, "interrupted dream").length).toBe(1);
  });
});

describe("10. Immediate freshness & automatic index sync after external file changes", () => {
  test("superseded decision disappears from search and wake immediately without running dream or index", () => {
    vault.upsertProjectProfile(vaultHome, "fresh-app", { purpose: "Freshness check" });
    const db = idx.openDb(vaultHome);
    const oldCard = vault.addCard(vaultHome, {
      project: "fresh-app",
      title: "DB Choice v1",
      cardType: "decision",
      body: "Use MySQL legacy engine for fresh-app.",
    });
    idx.upsertCard(db, oldCard, vaultHome);

    const newCard = vault.addCard(vaultHome, {
      project: "fresh-app",
      title: "DB Choice v2",
      cardType: "decision",
      body: "Use PostgreSQL primary engine for fresh-app.",
      supersedes: oldCard.id,
    });
    idx.upsertCard(db, newCard, vaultHome);
    db.close();

    // Immediately hidden in search without dream/rebuildIndex
    const hits = idx.search(vaultHome, "engine", { project: "fresh-app" });
    expect(hits.some((h) => h.id === oldCard.id)).toBe(false);
    expect(hits.some((h) => h.id === newCard.id)).toBe(true);

    // Immediately reflected in wake without dream!
    const wake = vault.wakeContext(vaultHome, { project: "fresh-app" });
    expect(wake).toContain("DB Choice v2");
    expect(wake).not.toContain("DB Choice v1");
  });

  test("automatically indexes externally added, modified, and deleted Markdown files (simulating git pull)", () => {
    const c1 = vault.addCard(vaultHome, {
      project: "sync-test",
      title: "Original Card",
      body: "Contains alphaorigin881.",
    });
    expect(idx.search(vaultHome, "alphaorigin881").length).toBe(1);

    // Simulate git pull adding a new card directly on disk
    const pulledPath = path.join(vaultHome, "projects", "sync-test", "pulled-card.md");
    fs.writeFileSync(
      pulledPath,
      "---\nid: sync-test_pulled123456\ntitle: \"Pulled Card\"\nproject: sync-test\ntype: note\nstatus: active\nvisibility: public\ntags: []\nupdated: 1700000000\n---\n\nContains betapulled992.\n",
      "utf8"
    );
    const pulledHits = idx.search(vaultHome, "betapulled992");
    expect(pulledHits.length).toBe(1);
    expect(pulledHits[0].title).toBe("Pulled Card");

    // Simulate git pull deleting the original card on disk
    fs.unlinkSync(path.join(vaultHome, c1.relPath));
    expect(idx.search(vaultHome, "alphaorigin881").length).toBe(0);
  });
});

describe("11. Project identity via Git remote URL & same-folder disambiguation", () => {
  test(
    "same folder name (clientA/api vs clientB/api) never leaks client A's private profile",
    () => {
      const repoA = path.join(tmpRoot, "clientA", "api");
      const repoB = path.join(tmpRoot, "clientB", "api");
      fs.mkdirSync(repoA, { recursive: true });
      fs.mkdirSync(repoB, { recursive: true });

      spawnSync("git", ["init", "-q"], { cwd: repoA });
      spawnSync("git", ["remote", "add", "origin", "git@github.com:clientA/api.git"], { cwd: repoA });
      spawnSync("git", ["init", "-q"], { cwd: repoB });
      spawnSync("git", ["remote", "add", "origin", "https://github.com/clientB/api.git"], { cwd: repoB });

      vault.upsertProjectProfile(vaultHome, "clienta-api", {
        purpose: "Client A top secret API",
        visibility: "private",
        repoPath: repoA,
      });

      // Opening clientB/api must NOT resolve to clientA's private profile!
      expect(vault.resolveProjectFromCwd(vaultHome, repoB)).toBeNull();
      const wakeB = vault.wakeContext(vaultHome, { cwd: repoB });
      expect(wakeB).not.toContain("Client A top secret API");

      // Cloning clientA/api to another directory on a different machine resolves via Git remote URL!
      const cloneA = path.join(tmpRoot, "other-machine", "renamed-folder");
      fs.mkdirSync(cloneA, { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: cloneA });
      spawnSync("git", ["remote", "add", "origin", "https://token@github.com/ClientA/api.git"], { cwd: cloneA });
      fs.rmSync(path.join(vaultHome, ".index", "local_paths.json"), { force: true });
      expect(vault.resolveProjectFromCwd(vaultHome, cloneA)).toBe("clienta-api");
    },
    15_000
  );

  test("private profile with NO Git remote saved never resolves by folder basename on another machine", () => {
    const localOnly = path.join(tmpRoot, "machine1", "shared-name");
    const unrelated = path.join(tmpRoot, "machine2", "shared-name");
    fs.mkdirSync(localOnly, { recursive: true });
    fs.mkdirSync(unrelated, { recursive: true });

    vault.upsertProjectProfile(vaultHome, "secret-local", {
      purpose: "Private repo with no git remote",
      visibility: "private",
      repoPath: localOnly,
    });
    // Simulate second PC without local_paths.json
    fs.rmSync(path.join(vaultHome, ".index", "local_paths.json"), { force: true });
    expect(vault.resolveProjectFromCwd(vaultHome, unrelated)).toBeNull();
  });
});

describe("12. Unicode, CJK, Bengali, C++/C# symbols, and search relevance cutoff", () => {
  test("supports Chinese, Bengali, and distinct C++ vs C# slugs and search queries", () => {
    expect(vault.slugify("中文项目")).toBe("中文项目");
    expect(vault.slugify("বাংলা অ্যাপ")).toBe("বাংলা-অ্যাপ");
    expect(vault.slugify("C++")).toBe("cpp");
    expect(vault.slugify("C#")).toBe("csharp");

    vault.addCard(vaultHome, {
      project: "中文项目",
      title: "中文搜索架构",
      body: "使用倒排索引进行快速全文检索和记忆管理。",
    });
    vault.addCard(vaultHome, {
      project: "বাংলা অ্যাপ",
      title: "বাংলা অথেনটিকেশন নোট",
      body: "টোকেন ভেরিফিকেশন এবং সেশন ম্যানেজমেন্ট।",
    });
    vault.addCard(vaultHome, {
      project: "C++",
      title: "C++ Arena Allocator",
      body: "Custom C++ memory pool for zero-copy buffers.",
    });
    vault.addCard(vaultHome, {
      project: "C#",
      title: "C# GC Tuning",
      body: "Server garbage collector tuning in C# runtime.",
    });

    const zhHits = idx.search(vaultHome, "全文检索");
    expect(zhHits.some((h) => h.project === "中文项目")).toBe(true);

    const bnHits = idx.search(vaultHome, "ভেরিফিকেশন");
    expect(bnHits.some((h) => h.project === "বাংলা-অ্যাপ")).toBe(true);

    const cppHits = idx.search(vaultHome, "C++");
    expect(cppHits.some((h) => h.project === "cpp")).toBe(true);
    expect(cppHits.some((h) => h.project === "csharp")).toBe(false);

    const csHits = idx.search(vaultHome, "C#");
    expect(csHits.some((h) => h.project === "csharp")).toBe(true);
    expect(csHits.some((h) => h.project === "cpp")).toBe(false);
  });

  test("filters stop-words and cuts off irrelevant lunch cards on authentication queries", () => {
    vault.addCard(vaultHome, {
      project: "app",
      title: "Authentication Flow",
      body: "JWT authentication tokens expire after 15 minutes with refresh rotation.",
    });
    vault.addCard(vaultHome, {
      project: "app",
      title: "Team Lunch Spot",
      body: "We went for lunch at the taco place in the plaza with the team.",
    });

    const hits = idx.search(vaultHome, "how does the authentication work for the app");
    expect(hits.some((h) => h.title === "Authentication Flow")).toBe(true);
    expect(hits.some((h) => h.title === "Team Lunch Spot")).toBe(false);
  });
});

describe("13. Archived projects, strict budgets, and accurate last_verified", () => {
  test("archived project's cards are excluded from default search and shown with includeSuperseded", () => {
    vault.upsertProjectProfile(vaultHome, "old-proj", { purpose: "Legacy service", status: "active" });
    vault.addCard(vaultHome, {
      project: "old-proj",
      title: "Old Billing Schema",
      body: "Uses deprecated-invoice-v1-xyz table.",
    });
    expect(idx.search(vaultHome, "deprecated-invoice-v1-xyz").length).toBe(1);

    // Archive the project — its cards must stop appearing in default search
    vault.upsertProjectProfile(vaultHome, "old-proj", { status: "archived" });
    expect(idx.search(vaultHome, "deprecated-invoice-v1-xyz").length).toBe(0);
    expect(idx.search(vaultHome, "deprecated-invoice-v1-xyz", { includeSuperseded: true }).length).toBe(1);
  });

  test("strictly enforces token budgets on wake (long USER.md) and search (JSON serialization size)", () => {
    // Long USER.md (~2000 tokens)
    const longUser = "# User Profile\n\n" + "Preference detail line about architecture and workflows.\n".repeat(150);
    fs.writeFileSync(path.join(vaultHome, "USER.md"), longUser, "utf8");

    const globalWake = vault.wakeContext(vaultHome, { budget: 600 });
    expect(vault.estimateTokens(globalWake)).toBeLessThanOrEqual(600);

    // Search JSON budget enforcement
    for (let i = 0; i < 10; i++) {
      vault.addCard(vaultHome, {
        project: "budget-proj",
        title: `Budgeted Architecture Card Number ${i} with descriptive metadata`,
        body: `Detailed architecture analysis about budgettoken${i} and distributed consensus protocols. `.repeat(6),
      });
    }
    const hits = idx.search(vaultHome, "architecture analysis distributed", { limit: 10, tokenBudget: 400 });
    const serialized = JSON.stringify(hits, null, 2);
    expect(vault.estimateTokens(serialized)).toBeLessThanOrEqual(400);
    expect(hits.length).toBeGreaterThan(0);
  });

  test("routine profile edits preserve last_verified instead of stamping today", () => {
    vault.upsertProjectProfile(vaultHome, "ver-proj", {
      purpose: "Verification date test",
      lastVerified: "2025-01-15",
    });
    vault.upsertProjectProfile(vaultHome, "ver-proj", {
      milestone: "v1.2",
      nextStep: "Write docs",
    });
    const parsed = vault.parseProjectProfile(vaultHome, "ver-proj")!;
    expect(parsed.lastVerified).toBe("2025-01-15");
    expect(parsed.milestone).toBe("v1.2");
  });
});

describe("14. Scanner accuracy: Bun+Vitest, pnpm, custom commands/entryPoints, and git drift noise", () => {
  test("detects bun run test for Bun+Vitest, pnpm commands, and preserves custom commands and entry points on --apply", () => {
    const bunVitestDir = path.join(tmpRoot, "bun-vitest");
    fs.mkdirSync(path.join(bunVitestDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(bunVitestDir, "bun.lock"), "", "utf8");
    fs.writeFileSync(path.join(bunVitestDir, "src", "index.ts"), "export {};\n", "utf8");
    fs.writeFileSync(
      path.join(bunVitestDir, "package.json"),
      JSON.stringify({ name: "bun-vitest", scripts: { build: "vite build", test: "vitest run" } }),
      "utf8"
    );
    const bunRep = vault.scanRepo(vaultHome, bunVitestDir, { project: "bun-vitest", initProfile: true });
    expect(bunRep.detectedTestCmd).toBe("bun run test");

    // Set custom build/test commands AND custom entry point, then run --apply -> all must be preserved!
    vault.upsertProjectProfile(vaultHome, "bun-vitest", {
      buildCmd: "bun run build:prod --minify",
      testCmd: "bun run test -- --coverage",
      entryPoints: ["src/index.ts", "cmd/worker/server.ts"],
    });
    vault.scanRepo(vaultHome, bunVitestDir, { project: "bun-vitest", apply: true });
    const prof = vault.parseProjectProfile(vaultHome, "bun-vitest")!;
    expect(prof.buildCmd).toBe("bun run build:prod --minify");
    expect(prof.testCmd).toBe("bun run test -- --coverage");
    expect(prof.entryPoints).toContain("cmd/worker/server.ts");

    // pnpm detection
    const pnpmDir = path.join(tmpRoot, "pnpm-app");
    fs.mkdirSync(pnpmDir, { recursive: true });
    fs.writeFileSync(path.join(pnpmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    fs.writeFileSync(
      path.join(pnpmDir, "package.json"),
      JSON.stringify({ name: "pnpm-app", scripts: { build: "tsc", test: "vitest" } }),
      "utf8"
    );
    const pnpmRep = vault.scanRepo(vaultHome, pnpmDir, { project: "pnpm-app" });
    expect(pnpmRep.detectedBuildCmd).toBe("pnpm run build");
    expect(pnpmRep.detectedTestCmd).toBe("pnpm test");
    expect(pnpmRep.detectedTools).toContain("pnpm");
  });

  test(
    "single normal git commit does not trigger noisy drift alerts",
    () => {
      const gitRepo = path.join(tmpRoot, "git-calm");
      fs.mkdirSync(gitRepo, { recursive: true });
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      spawnSync("git", ["init", "-q"], { cwd: gitRepo, env: gitEnv });
      fs.writeFileSync(path.join(gitRepo, "README.md"), "# Init\n", "utf8");
      spawnSync("git", ["add", "."], { cwd: gitRepo, env: gitEnv });
      spawnSync("git", ["commit", "-q", "-m", "initial"], { cwd: gitRepo, env: gitEnv });

      vault.scanRepo(vaultHome, gitRepo, { project: "git-calm", initProfile: true });

      // Add 1 normal commit
      fs.writeFileSync(path.join(gitRepo, "README.md"), "# Updated\n", "utf8");
      spawnSync("git", ["add", "."], { cwd: gitRepo, env: gitEnv });
      spawnSync("git", ["commit", "-q", "-m", "normal commit"], { cwd: gitRepo, env: gitEnv });

      const rep = vault.scanRepo(vaultHome, gitRepo, { project: "git-calm" });
      expect(rep.drift.length).toBe(0);
    },
    15_000
  );
});

describe("15. Secret scanning, SQLite busy_timeout, and privacy/concurrency/perf regressions", () => {
  test("blocks GitHub, AWS, GitLab, Azure, JWT, OpenAI, and password secrets unless CLI allowSecrets is set", () => {
    const fakeGithubPat = "ghp_" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8";
    const fakeGitlabPat = "glpat-" + "a1b2c3d4e5f6g7h8i9j0k1";
    const fakeJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const fakeAzureKey = "AccountKey=" + "A".repeat(44) + "==";

    expect(() =>
      vault.addCard(vaultHome, { project: "sec-test", title: "CI Token", body: `Export TOKEN=${fakeGithubPat}` })
    ).toThrow(/GitHub token/);
    expect(() =>
      vault.addCard(vaultHome, { project: "sec-test", title: "GL", body: `Token ${fakeGitlabPat}` })
    ).toThrow(/GitLab token/);
    expect(() =>
      vault.addCard(vaultHome, { project: "sec-test", title: "JWT", body: `Bearer ${fakeJwt}` })
    ).toThrow(/JWT token/);
    expect(() =>
      vault.addCard(vaultHome, { project: "sec-test", title: "Azure", body: fakeAzureKey })
    ).toThrow(/Azure key/);
    expect(() =>
      vault.addCard(vaultHome, { project: "sec-test", title: "Pass", body: "db_password = SuperSecretProdPass99!" })
    ).toThrow(/Hardcoded password/);
    expect(() =>
      vault.appendInbox(vaultHome, "sec-test", "Use AKIAIOSFODNN7EXAMPLE in prod")
    ).toThrow(/AWS access key/);

    // Explicit CLI-level override still works
    const allowed = vault.addCard(vaultHome, {
      project: "sec-test",
      title: "Example Placeholder",
      body: `Example: ${fakeGithubPat}`,
      allowSecrets: true,
    });
    expect(allowed.id).toContain("sec-test_");
  });

  test("SQLite opens with busy_timeout >= 5000ms", () => {
    const db = idx.openDb(vaultHome);
    try {
      const row = db.query("PRAGMA busy_timeout;").get() as { timeout?: number; busy_timeout?: number };
      const val = row.timeout ?? row.busy_timeout ?? 0;
      expect(val).toBeGreaterThanOrEqual(5000);
    } finally {
      db.close();
    }
  });

  test("closes remaining privacy gaps: status hides private project names, blocks fake type:profile cards, and hand-editing to private hides from wake immediately", () => {
    vault.upsertProjectProfile(vaultHome, "pub-svc", { purpose: "Public service", visibility: "public" });
    vault.upsertProjectProfile(vaultHome, "top-secret-svc", { purpose: "Secret service", visibility: "private" });
    vault.addCard(vaultHome, { project: "pub-svc", title: "Pub Card", body: "Public details." });
    vault.addCard(vaultHome, { project: "top-secret-svc", title: "Priv Card", body: "Secret details." });

    // 1. Default status hides private project names, includePrivate=true shows them
    const defaultStats = idx.getStats(vaultHome);
    expect(defaultStats.privateProfiles).toBe(1);
    expect(defaultStats.projects.some((p) => p.project === "top-secret-svc")).toBe(false);
    expect(defaultStats.projects.some((p) => p.project === "pub-svc")).toBe(true);

    const allStats = idx.getStats(vaultHome, { includePrivate: true });
    expect(allStats.projects.some((p) => p.project === "top-secret-svc")).toBe(true);

    // 2. addCard refuses type="profile", and even a hand-dropped fake profile card inside a private project stays private!
    expect(() =>
      vault.addCard(vaultHome, {
        project: "top-secret-svc",
        title: "Spoofed Profile",
        cardType: "profile",
        visibility: "public",
        body: "spoofed-leak-token-777",
      })
    ).toThrow(/type="profile"/);

    fs.writeFileSync(
      path.join(vaultHome, "projects", "top-secret-svc", "spoofed.md"),
      "---\nid: top-secret-svc_spoofed123\ntitle: \"Spoofed\"\nproject: top-secret-svc\ntype: profile\nstatus: active\nvisibility: public\ntags: []\nupdated: 1700000000\n---\n\nspoofed-leak-token-777\n",
      "utf8"
    );
    expect(idx.search(vaultHome, "spoofed-leak-token-777").length).toBe(0);
    expect(idx.search(vaultHome, "Secret details").some((h) => h.project === "top-secret-svc")).toBe(false);

    // 3. Hand-editing a public profile to visibility: private immediately hides it from wake without any write/dream!
    const pubProfPath = path.join(vaultHome, "projects", "pub-svc", "PROJECT.md");
    fs.writeFileSync(
      pubProfPath,
      fs.readFileSync(pubProfPath, "utf8").replace("visibility: public", "visibility: private"),
      "utf8"
    );
    const wakeNow = vault.wakeContext(vaultHome);
    expect(wakeNow).not.toContain("pub-svc");
  });

  test("preserves custom frontmatter & text above first ## and never duplicates ## headings across repeated notes saves", () => {
    vault.upsertProjectProfile(vaultHome, "rich-prof", {
      purpose: "Rich profile",
      notes: "Intro note.\n\n## Subheading Inside Notes\nDetail line.",
    });
    const pPath = path.join(vaultHome, "projects", "rich-prof", "PROJECT.md");
    let raw = fs.readFileSync(pPath, "utf8");
    raw = raw
      .replace("last_commit:", 'owner: "alice"\nlast_commit:')
      .replace("# rich-prof\n", "# rich-prof\n\nCustom intro paragraph above first H2.\n");
    fs.writeFileSync(pPath, raw, "utf8");

    // Repeatedly save the same notes containing a ## heading 3 times
    for (let i = 0; i < 3; i++) {
      vault.upsertProjectProfile(vaultHome, "rich-prof", {
        milestone: `v1.${i}`,
        notes: "Intro note.\n\n## Subheading Inside Notes\nDetail line.",
      });
    }

    const finalRaw = fs.readFileSync(pPath, "utf8");
    expect(finalRaw).toContain('owner: "alice"');
    expect(finalRaw).toContain("Custom intro paragraph above first H2.");
    expect((finalRaw.match(/## Subheading Inside Notes/g) || []).length).toBe(1);
  });

  test(
    "simultaneous dream processes never duplicate inbox notes",
    async () => {
      for (let i = 0; i < 30; i++) {
        vault.appendInbox(vaultHome, "conc-proj", `Concurrent inbox item number ${i} with unique content ${i * 17}.`);
      }
      const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
      const runOne = () =>
        new Promise<number>((resolve) => {
          const p = spawn("bun", ["run", cliPath, "--home", vaultHome, "dream"], { stdio: "ignore" });
          p.on("exit", (code) => resolve(code ?? 1));
        });

      const codes = await Promise.all([runOne(), runOne(), runOne()]);
      expect(codes).toEqual([0, 0, 0]);

      const projDir = path.join(vaultHome, "projects", "conc-proj");
      const cardFiles = fs
        .readdirSync(projDir)
        .filter((f) => f.endsWith(".md") && f !== "PROJECT.md" && f !== "GOAL.md");
      expect(cardFiles.length).toBe(30);
    },
    15_000
  );

  test(
    "O(1) write and O(dirs) search stay fast on a 500-card vault",
    () => {
      const projs = ["p1", "p2", "p3", "p4", "p5"];
      for (const p of projs) vault.upsertProjectProfile(vaultHome, p, { purpose: `Project ${p}` });
      for (let i = 0; i < 500; i++) {
        vault.addCard(vaultHome, {
          project: projs[i % 5],
          title: `Card ${i}`,
          body: `Routine benchmark note ${i} for project ${projs[i % 5]}.`,
        });
      }
      vault.addCard(vaultHome, { project: "p1", title: "Needle Card", body: "Unique needle-quantum-7412 marker." });
      idx.rebuildIndex(vaultHome);

      const db = idx.openDb(vaultHome);
      try {
        const tAdd0 = performance.now();
        const added = vault.addCard(vaultHome, { project: "p1", title: "Fast Add", body: "Added fast." });
        idx.upsertCard(db, added, vaultHome);
        const addMs = performance.now() - tAdd0;

        const tSearch0 = performance.now();
        const hits = idx.search(vaultHome, "needle-quantum-7412", { db });
        const searchMs = performance.now() - tSearch0;

        expect(hits.length).toBe(1);
        expect(addMs).toBeLessThan(250);
        expect(searchMs).toBeLessThan(250);
      } finally {
        db.close();
      }
    },
    30_000
  );
});

describe("16. Large-vault hand-edits/adds, fresh-clone wake, prose secrets, and supersedes warnings", () => {
  test(
    "detects hand-edited text and hand-marked private cards in vaults over 200 files",
    () => {
      const projs = ["p1", "p2", "p3", "p4", "p5"];
      for (const p of projs) vault.upsertProjectProfile(vaultHome, p, { purpose: `Project ${p}` });
      for (let i = 0; i < 240; i++) {
        vault.addCard(vaultHome, {
          project: projs[i % 5],
          title: `Bulk Card ${i}`,
          body: `Bulk content line ${i} for project ${projs[i % 5]}.`,
        });
      }
      const target = vault.addCard(vaultHome, {
        project: "p1",
        title: "Editable Card",
        body: "Original unique phrase zebraalpha98765.",
      });
      idx.rebuildIndex(vaultHome);

      // 1. Hand-edit body on disk to new phrase (in a >200-file vault!)
      const targetPath = path.join(vaultHome, target.relPath);
      const oldRaw = fs.readFileSync(targetPath, "utf8");
      fs.writeFileSync(
        targetPath,
        oldRaw.replace("zebraalpha98765", "giraffebeta54321"),
        "utf8"
      );

      // Searching old phrase must NOT return stale text; searching new phrase MUST find it!
      expect(idx.search(vaultHome, "zebraalpha98765").length).toBe(0);
      const newHits = idx.search(vaultHome, "giraffebeta54321");
      expect(newHits.length).toBe(1);
      expect(newHits[0].id).toBe(target.id);

      // 2. Hand-mark the card `visibility: private` on disk -> must immediately disappear from unscoped search!
      fs.writeFileSync(
        targetPath,
        fs.readFileSync(targetPath, "utf8").replace("visibility: public", "visibility: private"),
        "utf8"
      );
      expect(idx.search(vaultHome, "giraffebeta54321").length).toBe(0);
      expect(idx.search(vaultHome, "giraffebeta54321", { project: "p1" }).length).toBe(1);
    },
    30_000
  );

  test(
    "hand-added card is still indexed even when MemTree writes another card to the same project before search",
    () => {
      for (let i = 0; i < 210; i++) {
        vault.addCard(vaultHome, { project: "app", title: `Seed ${i}`, body: `Seed card body ${i}.` });
      }
      idx.rebuildIndex(vaultHome);

      // Hand-add a card file directly on disk
      const handPath = path.join(vaultHome, "projects", "app", "hand-added-card.md");
      fs.writeFileSync(
        handPath,
        "---\nid: app_handadded999\ntitle: \"Hand Added Note\"\nproject: app\ntype: note\nstatus: active\nvisibility: public\ntags: []\nupdated: 1700000000\n---\n\nContains hand-added-quartz-555.\n",
        "utf8"
      );

      // Now MemTree writes ANOTHER card to the exact same project BEFORE any search runs!
      const db = idx.openDb(vaultHome);
      const memCard = vault.addCard(vaultHome, { project: "app", title: "MemTree Write", body: "Written by MemTree." });
      idx.upsertCard(db, memCard, vaultHome);
      db.close();

      // Next search MUST still index and return the hand-added card!
      const hits = idx.search(vaultHome, "hand-added-quartz-555");
      expect(hits.length).toBe(1);
      expect(hits[0].id).toBe("app_handadded999");
    },
    30_000
  );

  test("wake shows recent activity immediately on a fresh clone with no SQLite index or GOAL.md", () => {
    vault.upsertProjectProfile(vaultHome, "clone-app", { purpose: "Fresh clone test" });
    vault.addCard(vaultHome, { project: "clone-app", title: "Remote Decision", body: "Created on another machine." });

    // Simulate a fresh git clone: delete .index/ and GOAL.md
    fs.rmSync(path.join(vaultHome, ".index"), { recursive: true, force: true });
    fs.rmSync(path.join(vaultHome, "projects", "clone-app", "GOAL.md"), { force: true });

    const wakeOut = vault.wakeContext(vaultHome, { project: "clone-app" });
    expect(wakeOut).toContain("Remote Decision");
  });

  test("secret scanner allows harmless prose like 'access_token: refreshed every hour' while blocking real secrets", () => {
    const ok = vault.addCard(vaultHome, {
      project: "docs",
      title: "Auth Token Lifecycle",
      body: "access_token: refreshed every hour; password: required for admin login; api_key: stored in vault.",
    });
    expect(ok.id).toContain("docs_");

    expect(() =>
      vault.addCard(vaultHome, {
        project: "docs",
        title: "Real Secret",
        body: "access_token: a8f5f167f44f4964e6c998dee827110c",
      })
    ).toThrow(/Hardcoded password or secret assignment/);
  });

  test("warns when superseding a nonexistent card ID in vault, CLI, and MCP", () => {
    const c = vault.addCard(vaultHome, {
      project: "warn-proj",
      title: "New Decision",
      body: "Replaces a typo ID.",
      supersedes: "warn-proj_doesnotexist",
    });
    expect(c.supersededMissing).toBe(true);

    const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
    const res = spawnSync(
      "bun",
      [
        "run",
        cliPath,
        "--home",
        vaultHome,
        "add",
        "--project",
        "warn-proj",
        "--title",
        "CLI Decision",
        "--body",
        "Body text.",
        "--supersedes",
        "warn-proj_missing999",
      ],
      { encoding: "utf8" }
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("warn-proj_missing999");
  });
});

describe("17. SQL private pre-filtering, wake/MCP hand-edit sync, secret rules, and project subfolders", () => {
  test("45 private matching cards never crowd out a matching public card in unscoped search", () => {
    vault.upsertProjectProfile(vaultHome, "secret-bulk", { purpose: "Private bulk", visibility: "private" });
    vault.upsertProjectProfile(vaultHome, "public-app", { purpose: "Public app", visibility: "public" });

    for (let i = 0; i < 45; i++) {
      vault.addCard(vaultHome, {
        project: "secret-bulk",
        title: `SharedTerm Secret ${i}`,
        body: `deploymentstrategy999 deploymentstrategy999 secret details ${i}`,
      });
    }
    const pub = vault.addCard(vaultHome, {
      project: "public-app",
      title: "Public Deployment Guide",
      body: "Contains deploymentstrategy999 once in public project.",
    });
    idx.rebuildIndex(vaultHome);

    const hits = idx.search(vaultHome, "deploymentstrategy999");
    expect(hits.length).toBe(1);
    expect(hits[0].id).toBe(pub.id);
    expect(hits[0].project).toBe("public-app");
  });

  test(
    "wake catches hand-superseded cards and MCP startup scan catches pre-startup hand-edits in >200-file vaults",
    async () => {
      vault.upsertProjectProfile(vaultHome, "large", { purpose: "Large vault" });
      for (let i = 0; i < 220; i++) {
        vault.addCard(vaultHome, {
          project: "large",
          title: `Filler ${i}`,
          body: `Commonword9911 filler text ${i}.`,
        });
      }
      const target = vault.addCard(vaultHome, {
        project: "large",
        title: "Supersedable Decision",
        body: "Commonword9911 initial decision.",
      });
      const editTarget = vault.addCard(vaultHome, {
        project: "large",
        title: "Pre-MCP Hand Edit",
        body: "Commonword9911 original text.",
      });
      idx.rebuildIndex(vaultHome);

      // 1. Hand-mark target as superseded -> CLI wake must NOT show it!
      const supPath = path.join(vaultHome, target.relPath);
      fs.writeFileSync(
        supPath,
        fs.readFileSync(supPath, "utf8").replace("status: active", "status: superseded"),
        "utf8"
      );
      const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
      const wakeRes = spawnSync("bun", ["run", cliPath, "--home", vaultHome, "wake", "--project", "large"], {
        encoding: "utf8",
      });
      expect(wakeRes.status).toBe(0);
      expect(wakeRes.stdout).not.toContain("Supersedable Decision");

      // 2. Hand-add a brand new word BEFORE MCP starts, then search `newWord commonWord` over MCP!
      const editPath = path.join(vaultHome, editTarget.relPath);
      fs.writeFileSync(
        editPath,
        fs.readFileSync(editPath, "utf8").replace("original text.", "original text with unicorntoken8844."),
        "utf8"
      );

      const proc = spawn("bun", ["run", cliPath, "--home", vaultHome, "mcp"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      proc.stdout.on("data", (d) => (out += d.toString()));
      const reqs = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memtree_search", arguments: { query: "unicorntoken8844 commonword9911" } } },
      ];
      for (const r of reqs) proc.stdin.write(JSON.stringify(r) + "\n");
      proc.stdin.end();
      await new Promise<void>((resolve) => proc.on("close", () => resolve()));

      const lines = out.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
      const callRes = lines.find((m) => m.id === 2);
      const hits = JSON.parse(callRes.result.content[0].text);
      expect(hits.some((h: any) => h.id === editTarget.id)).toBe(true);
    },
    30_000
  );

  test("secret scanner allows code/env refs, file paths, and prose while catching passphrases, camelCase, AWS, and JSON keys", () => {
    // Allowed: code/env references, property chains, file paths, kebab prose, and English prose words
    for (const safeSample of [
      "api_key: process.env.API_KEY",
      "api_key: process.env['API_KEY']",
      'api_key: process.env["API_KEY"]',
      "api_key: os.environ['API_KEY']",
      "secret_key: Bun.env.SECRET_KEY",
      "password: req.body.password",
      "secret_key: /etc/secrets/key.pem",
      "password: C:\\Users\\alice\\secret.txt",
      "api_key: config/secrets.json",
      "secret_key: ~/.ssh/id_ed25519",
      "api_key: must-be-rotated",
      "password: authentication",
      "access_token: refreshed every hour",
      "api_key: process.env[ 'API_KEY' ]",
      "api_key: os.getenv( 'API_KEY' )",
      'api_key: os.environ.get( "API_KEY" )',
      "password: required for admin login",
      "password: hashed with bcrypt before storing",
    ]) {
      expect(() =>
        vault.addCard(vaultHome, { project: "sec", title: "Safe Note", body: safeSample })
      ).not.toThrow();
    }

    // Blocked: passphrases, ALL_CAPS+digits passwords, camelCase keys, AWS_SECRET_ACCESS_KEY, and JSON-style secrets
    for (const secretSample of [
      "password: correcthorsebattery",
      "password: correct horse battery staple",
      "password: ILOVE_YOU_2024",
      "apiKey: 'myRealSecretKey9876'",
      'apiKey: "supersecretapikey"',
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      '{"api_key": "myRealSecretKey99"}',
      '{"password": "correcthorsebattery"}',
    ]) {
      expect(() =>
        vault.addCard(vaultHome, { project: "sec", title: "Leak", body: secretSample })
      ).toThrow(/Refused to save potential secret/);
    }
  });

  test("cards in project subfolders appear in wake (both indexed and fresh clone)", () => {
    vault.upsertProjectProfile(vaultHome, "subproj", { purpose: "Nested cards" });
    const subDir = path.join(vaultHome, "projects", "subproj", "auth");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, "jwt-policy.md"),
      `---\nid: subproj_nested1\ntitle: "Nested JWT Policy"\nproject: subproj\ntype: decision\nstatus: active\nvisibility: public\nupdated: 1735000000\n---\n\nAlways validate issuer.\n`,
      "utf8"
    );

    // 1. Fresh clone (no SQLite index)
    fs.rmSync(path.join(vaultHome, ".index"), { recursive: true, force: true });
    const freshWake = vault.wakeContext(vaultHome, { project: "subproj" });
    expect(freshWake).toContain("Nested JWT Policy");

    // 2. Indexed vault
    idx.rebuildIndex(vaultHome);
    const indexedWake = vault.wakeContext(vaultHome, { project: "subproj" });
    expect(indexedWake).toContain("Nested JWT Policy");
  });

  test(
    "CLI prints a helpful --refresh/index hint on 0-hit >500-file search and --refresh catches hand edits immediately",
    () => {
      vault.upsertProjectProfile(vaultHome, "huge", { purpose: "Hint & refresh test" });
      for (let i = 0; i < 510; i++) {
        fs.writeFileSync(
          path.join(vaultHome, "projects", "huge", `huge-${i}.md`),
          `---\nid: huge_${i}\ntitle: "Huge ${i}"\nproject: huge\ntype: note\nstatus: active\nvisibility: public\nupdated: 1700000000\n---\n\nsharedterm555 fillerword${i}\n`,
          "utf8"
        );
      }
      idx.rebuildIndex(vaultHome);

      const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
      const txtRes = spawnSync("bun", ["run", cliPath, "--home", vaultHome, "search", "nonexistentxyz999"], {
        encoding: "utf8",
      });
      expect(txtRes.status).toBe(0);
      expect(txtRes.stdout).toContain("--refresh");
      expect(txtRes.stdout).toContain("memtree index");

      const jsonRes = spawnSync("bun", ["run", cliPath, "--home", vaultHome, "search", "nonexistentxyz999", "--json"], {
        encoding: "utf8",
      });
      expect(jsonRes.status).toBe(0);
      expect(JSON.parse(jsonRes.stdout)).toEqual([]);

      // Hand-edit one card with a brand-new term -> explicit --refresh catches it even on a mixed query!
      const editedFile = path.join(vaultHome, "projects", "huge", "huge-42.md");
      fs.writeFileSync(
        editedFile,
        fs.readFileSync(editedFile, "utf8").replace("fillerword42", "fillerword42 freshedittoken777"),
        "utf8"
      );
      const refRes = spawnSync(
        "bun",
        ["run", cliPath, "--home", vaultHome, "search", "freshedittoken777 sharedterm555", "--refresh", "--json"],
        { encoding: "utf8" }
      );
      expect(refRes.status).toBe(0);
      const hits = JSON.parse(refRes.stdout);
      expect(hits.some((h: any) => h.id === "huge_42")).toBe(true);
    },
    30_000
  );

  test(
    "dream-sync only untracks exact-depth MEMORY.md and projects/*/GOAL.md, preserving nested notes like projects/demo/notes/GOAL.md",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "memtree-sync-nested-"));
      try {
        const remoteDir = path.join(tmp, "remote.git");
        const repoDir = path.join(tmp, "vault");
        const cloneDir = path.join(tmp, "verify");
        const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
        const scriptsDir = path.resolve(import.meta.dir, "..", "scripts");

        const git = (cwd: string, args: string[]) => {
          const r = spawnSync("git", args, { cwd, encoding: "utf8" });
          if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
          return r.stdout;
        };

        git(tmp, ["init", "--bare", remoteDir]);
        git(tmp, ["clone", remoteDir, repoDir]);
        git(repoDir, ["config", "user.email", "tester@example.com"]);
        git(repoDir, ["config", "user.name", "Tester"]);

        vault.initVault(repoDir);
        vault.upsertProjectProfile(repoDir, "demo", { purpose: "Nested GOAL regression" });
        vault.addCard(repoDir, { project: "demo", title: "Base Note", body: "Base body." });
        vault.runDream(repoDir);

        // Simulate a legacy vault tracking MEMORY.md & projects/demo/GOAL.md PLUS nested user notes named GOAL.md / MEMORY.md
        const nestedDir = path.join(repoDir, "projects", "demo", "notes");
        fs.mkdirSync(nestedDir, { recursive: true });
        const nestedGoal = path.join(nestedDir, "GOAL.md");
        const nestedMem = path.join(nestedDir, "MEMORY.md");
        fs.writeFileSync(nestedGoal, "# Personal Goal Notes\n\nv1 committed content.\n", "utf8");
        fs.writeFileSync(nestedMem, "# Personal Memory Notes\n\nv1 committed memory.\n", "utf8");
        fs.writeFileSync(path.join(repoDir, ".gitignore"), ".index/\n*.db*\n", "utf8");

        git(repoDir, ["add", "-f", "MEMORY.md", "projects/demo/GOAL.md", "projects/demo/notes/GOAL.md", "projects/demo/notes/MEMORY.md", ".gitignore", "projects/demo/"]);
        git(repoDir, ["commit", "-m", "legacy vault with nested GOAL.md"]);
        git(repoDir, ["push", "-u", "origin", "HEAD"]);

        // Stage an edit to the nested note (and keep working tree slightly different to verify staged-only edits aren't dropped!)
        fs.writeFileSync(nestedGoal, "# Personal Goal Notes\n\nv2 staged edit that MUST survive sync.\n", "utf8");
        git(repoDir, ["add", "projects/demo/notes/GOAL.md"]);

        // Run the platform-native dream-sync script
        if (process.platform === "win32") {
          const shim = path.join(tmp, "memtree-shim.cmd");
          fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" run "${cliPath}" %*\r\n`, "utf8");
          const ps1 = path.join(scriptsDir, "dream-sync.ps1");
          const res = spawnSync(
            "powershell",
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-HomeDir", repoDir, "-MemTreeBin", shim, "-PushGit"],
            { encoding: "utf8", timeout: 30_000 }
          );
          expect(res.status).toBe(0);
        } else {
          const shim = path.join(tmp, "memtree-shim.sh");
          fs.writeFileSync(shim, `#!/usr/bin/env bash\nexec "${process.execPath}" run "${cliPath}" "$@"\n`, "utf8");
          fs.chmodSync(shim, 0o755);
          const sh = path.join(scriptsDir, "dream-sync.sh");
          const res = spawnSync("bash", [sh, "--home", repoDir, "--push"], {
            env: { ...process.env, MEMTREE_BIN: shim },
            encoding: "utf8",
            timeout: 30_000,
          });
          expect(res.status).toBe(0);
        }

        // Verify on a fresh clone from remote: generated caches untracked, nested user notes intact & updated!
        git(tmp, ["clone", remoteDir, cloneDir]);
        const trackedTopCaches = git(cloneDir, ["ls-files", "--", "MEMORY.md", "projects/demo/GOAL.md"]).trim();
        expect(trackedTopCaches).toBe("");

        const trackedNested = git(cloneDir, ["ls-files", "--", "projects/demo/notes/GOAL.md", "projects/demo/notes/MEMORY.md"])
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        expect(trackedNested).toContain("projects/demo/notes/GOAL.md");
        expect(trackedNested).toContain("projects/demo/notes/MEMORY.md");
        expect(fs.readFileSync(path.join(cloneDir, "projects", "demo", "notes", "GOAL.md"), "utf8")).toContain(
          "v2 staged edit that MUST survive sync."
        );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000
  );
});






