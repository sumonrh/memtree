#!/usr/bin/env node
/**
 * MEMTREE ANTIGRAVITY WAKE HOOK — PreInvocation handler (thin single-source-of-truth wrapper)
 *
 * Delegates directly to `memtree wake --cwd <workspacePath> --budget 600` so CLI, MCP,
 * and Antigravity hooks share 100% identical logic (private-project isolation, drift alerts,
 * canonical skill mapping, and token budgeting) with zero duplicated parsing code.
 *
 * Fires strictly once per conversation (`invocationNum === 1` + atomic mkdir guard).
 * Fails open (`{}`) on any error or when `MEMTREE_DISABLE_HOOK=1`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function pass() {
  process.stdout.write("{}\n");
  process.exit(0);
}

function resolveVaultHome() {
  const envHome = (process.env.MEMTREE_HOME || "").trim();
  return envHome || path.join(os.homedir(), ".memtree");
}

function resolveMemtreeCommand() {
  const envBin = (process.env.MEMTREE_BIN || "").trim();
  if (envBin && fs.existsSync(envBin)) return { cmd: envBin, prefix: [] };

  // Check Antigravity mcp_config.json for registered memtree binary
  const mcpCfg = path.join(os.homedir(), ".gemini", "antigravity", "mcp_config.json");
  if (fs.existsSync(mcpCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mcpCfg, "utf8"));
      const cmd = parsed?.mcpServers?.memtree?.command;
      if (cmd && fs.existsSync(cmd)) return { cmd, prefix: [] };
    } catch {}
  }

  // Sibling dist binary (when running from repo/antigravity-plugin/scripts/)
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  for (const name of ["memtree.exe", "memtree"]) {
    const candidate = path.resolve(scriptDir, "..", "..", "dist", name);
    if (fs.existsSync(candidate)) return { cmd: candidate, prefix: [] };
  }

  return { cmd: "memtree", prefix: [] };
}

function gcOldMarkers(stateDir) {
  try {
    const cutoff = Date.now() - 7 * 86_400_000;
    for (const ent of fs.readdirSync(stateDir)) {
      if (!ent.startsWith("hook_woke_")) continue;
      const p = path.join(stateDir, ent);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch {}
}

function main() {
  const disabled = (process.env.MEMTREE_DISABLE_HOOK || "").trim().toLowerCase();
  if (["1", "true", "yes"].includes(disabled)) pass();

  const vaultHome = resolveVaultHome();
  if (!fs.existsSync(vaultHome)) pass();

  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    pass();
  }
  if (!raw.trim()) pass();

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    pass();
  }

  const invocationNum = Number.parseInt(String(data.invocationNum ?? "0"), 10);
  if (invocationNum !== 1) pass();

  const convId = String(data.conversationId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "") || "unknown";
  const stateDir = path.join(vaultHome, ".index");
  fs.mkdirSync(stateDir, { recursive: true });
  gcOldMarkers(stateDir);

  try {
    fs.mkdirSync(path.join(stateDir, `hook_woke_${convId}`));
  } catch {
    pass();
  }

  const wsArr = Array.isArray(data.workspacePaths) ? data.workspacePaths : [];
  let workspacePath = wsArr.length > 0 ? String(wsArr[0]) : "";
  if (workspacePath.startsWith("file://")) {
    try {
      workspacePath = fileURLToPath(workspacePath);
    } catch {}
  }

  const budget = (process.env.MEMTREE_WAKE_BUDGET || "600").trim();
  const { cmd, prefix } = resolveMemtreeCommand();
  const args = [...prefix, "--home", vaultHome, "wake", "--budget", budget];
  if (workspacePath) args.push("--cwd", workspacePath);

  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 1500,
    windowsHide: true,
  });

  if (res.error || res.status !== 0) pass();
  const body = (res.stdout || "").replace(/\r\n/g, "\n").trim();
  if (!body) pass();

  const msg = `[MemTree Auto-Wake]\n\n${body}`;
  process.stdout.write(JSON.stringify({ injectSteps: [{ ephemeralMessage: msg }] }) + "\n");
  process.exit(0);
}

main();
