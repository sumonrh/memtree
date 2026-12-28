import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const MEMTREE_BIN = process.env.MEMTREE_BIN || path.resolve(import.meta.dir, "..", "dist", "memtree.exe");
const EXPORT_DIR = process.env.MEMPALACE_EXPORT_DIR || path.resolve(import.meta.dir, "..", "..", "mempalace-export");
const BENCH_VAULT = path.resolve(import.meta.dir, "..", "_bench_vault");
const REAL_VAULT = process.env.MEMTREE_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".memtree");
const MEMPALACE_DIR = path.join(process.env.USERPROFILE || process.env.HOME || "", ".config", "mempalace");

const QUERIES = (
  process.env.BENCH_QUERIES ||
  "database migration,authentication token,build pipeline,API architecture,deployment config"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const SAMPLE_PROJECT = process.env.BENCH_PROJECT || "sample-project";

function dirSizeBytes(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return total;
}

function getProcessTreeRamMb(rootPid: number): number {
  const ps = `
    $pids = @(${rootPid})
    $all = Get-CimInstance Win32_Process
    $changed = $true
    while ($changed) {
      $changed = $false
      foreach ($p in $all) {
        if ($pids -contains $p.ParentProcessId -and -not ($pids -contains $p.ProcessId)) {
          $pids += $p.ProcessId
          $changed = $true
        }
      }
    }
    ($all | Where-Object { $pids -contains $_.ProcessId } | Measure-Object WorkingSetSize -Sum).Sum
  `;
  const res = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  const bytes = Number.parseFloat((res.stdout || "").trim());
  return Number.isFinite(bytes) ? bytes / 1048576 : 0;
}

function timeCli(cmd: string, args: string[]): { ms: number; chars: number; ok: boolean; stdout: string } {
  const t0 = performance.now();
  const res = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  const ms = performance.now() - t0;
  const out = (res.stdout || "") + (res.stderr || "");
  return { ms, chars: (res.stdout || "").length, ok: res.status === 0, stdout: out };
}

async function benchWarmMcpServer(
  cmd: string,
  args: string[],
  searchTool: string,
  buildArgs: (q: string) => Record<string, unknown>
) {
  const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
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

  let reqId = 1;
  const call = (method: string, params: any = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = reqId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout on ${method}`));
      }, 30_000);
      pending.set(id, (v) => {
        clearTimeout(timer);
        resolve(v);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const tInit0 = performance.now();
  await call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "bench", version: "1" },
  });
  // Send notifications/initialized (required by strict MCP servers like Python FastMCP)
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const initMs = performance.now() - tInit0;
  const idleRamMb = getProcessTreeRamMb(child.pid!);

  const latencies: number[] = [];
  const charCounts: number[] = [];
  for (const q of QUERIES) {
    const t0 = performance.now();
    const resp = await call("tools/call", { name: searchTool, arguments: buildArgs(q) });
    latencies.push(performance.now() - t0);
    const txt = resp?.result?.content?.[0]?.text || JSON.stringify(resp?.result || "");
    charCounts.push(txt.length);
  }
  const activeRamMb = getProcessTreeRamMb(child.pid!);
  child.kill();
  return { initMs, idleRamMb, activeRamMb, latencies, charCounts };
}

function median(arr: number[]): number {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] || 0;
}

function avg(arr: number[]): number {
  return arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
}

async function main() {
  if (fs.existsSync(BENCH_VAULT)) fs.rmSync(BENCH_VAULT, { recursive: true, force: true });

  console.log("=== 1. Importing export into isolated MemTree benchmark vault ===");
  const imp = timeCli(MEMTREE_BIN, ["--home", BENCH_VAULT, "import-mempalace", EXPORT_DIR]);
  console.log(imp.stdout.trim());

  const rebuild = timeCli(MEMTREE_BIN, ["--home", BENCH_VAULT, "index"]);
  console.log("Index rebuild:", rebuild.stdout.trim());

  // Disk sizes
  const mtTotalMb = dirSizeBytes(BENCH_VAULT) / 1048576;
  const mtIndexMb = dirSizeBytes(path.join(BENCH_VAULT, ".index")) / 1048576;
  const mtMdMb = mtTotalMb - mtIndexMb;
  const mpTotalMb = dirSizeBytes(MEMPALACE_DIR) / 1048576;

  // Fair Warm MCP vs Warm MCP
  console.log("=== 2. Benchmarking Warm MCP (MemTree vs MemPalace) ===");
  const mtWarm = await benchWarmMcpServer(MEMTREE_BIN, ["--home", BENCH_VAULT, "mcp"], "memtree_search", (q) => ({
    query: q,
    limit: 5,
    budget: 400,
  }));

  let mpWarm: Awaited<ReturnType<typeof benchWarmMcpServer>> | null = null;
  try {
    mpWarm = await benchWarmMcpServer("mempalace-mcp", [], "mempalace_search", (q) => ({
      query: q,
      limit: 5,
    }));
  } catch (e: any) {
    console.log("MemPalace warm MCP skipped:", e.message);
  }

  // Fair Cold CLI vs Cold CLI
  console.log("=== 3. Benchmarking Cold CLI (MemTree vs MemPalace) ===");
  const mtColdMs: number[] = [];
  const mpColdMs: number[] = [];
  const mpColdChars: number[] = [];

  for (const q of QUERIES) {
    mtColdMs.push(timeCli(MEMTREE_BIN, ["--home", BENCH_VAULT, "search", q, "--limit", "5", "--budget", "400"]).ms);
    const rMp = timeCli("mempalace", ["search", q]);
    mpColdMs.push(rMp.ms);
    mpColdChars.push(rMp.chars);
  }

  // Wake-up (isolated bench vault + real vault measurement)
  const mtBenchWake = timeCli(MEMTREE_BIN, ["--home", BENCH_VAULT, "wake", "--project", SAMPLE_PROJECT, "--budget", "600"]);
  const mtRealGlobalWake = fs.existsSync(REAL_VAULT)
    ? timeCli(MEMTREE_BIN, ["--home", REAL_VAULT, "wake", "--budget", "600"])
    : null;
  const mtRealProjWake = fs.existsSync(REAL_VAULT)
    ? timeCli(MEMTREE_BIN, ["--home", REAL_VAULT, "wake", "--project", "memtree", "--budget", "600"])
    : null;
  const mpWake = timeCli("mempalace", ["wake-up"]);

  // Writes
  const mtInbox = timeCli(MEMTREE_BIN, ["--home", BENCH_VAULT, "inbox", "--project", SAMPLE_PROJECT, "Benchmark note"]);
  const mtAdd = timeCli(MEMTREE_BIN, [
    "--home",
    BENCH_VAULT,
    "add",
    "--project",
    SAMPLE_PROJECT,
    "--title",
    "Bench Card",
    "--body",
    "Quick benchmark decision card.",
  ]);

  const summary = {
    disk_mb: {
      memtree_total: Number(mtTotalMb.toFixed(2)),
      memtree_markdown_git: Number(mtMdMb.toFixed(2)),
      memtree_sqlite_cache: Number(mtIndexMb.toFixed(2)),
      mempalace_total: Number(mpTotalMb.toFixed(2)),
    },
    single_mcp_process_ram_mb: {
      memtree_idle: Number(mtWarm.idleRamMb.toFixed(1)),
      memtree_active: Number(mtWarm.activeRamMb.toFixed(1)),
      mempalace_idle: mpWarm ? Number(mpWarm.idleRamMb.toFixed(1)) : null,
      mempalace_active: mpWarm ? Number(mpWarm.activeRamMb.toFixed(1)) : null,
    },
    warm_mcp_vs_warm_mcp_ms: {
      memtree_init: Number(mtWarm.initMs.toFixed(1)),
      mempalace_init: mpWarm ? Number(mpWarm.initMs.toFixed(1)) : null,
      memtree_median: Number(median(mtWarm.latencies).toFixed(2)),
      memtree_avg: Number(avg(mtWarm.latencies).toFixed(2)),
      mempalace_median: mpWarm ? Number(median(mpWarm.latencies).toFixed(2)) : null,
      mempalace_avg: mpWarm ? Number(avg(mpWarm.latencies).toFixed(2)) : null,
      speedup_median: mpWarm ? Number((median(mpWarm.latencies) / Math.max(0.01, median(mtWarm.latencies))).toFixed(1)) : null,
    },
    cold_cli_vs_cold_cli_ms: {
      memtree_median: Number(median(mtColdMs).toFixed(1)),
      mempalace_median: Number(median(mpColdMs).toFixed(1)),
      speedup_median: Number((median(mpColdMs) / Math.max(0.01, median(mtColdMs))).toFixed(1)),
    },
    tokens_est: {
      memtree_warm_search_avg: Math.round(avg(mtWarm.charCounts) / 4),
      mempalace_warm_search_avg: mpWarm ? Math.round(avg(mpWarm.charCounts) / 4) : Math.round(avg(mpColdChars) / 4),
      memtree_bench_wake_ms: Number(mtBenchWake.ms.toFixed(1)),
      memtree_bench_wake_tokens: Math.round(mtBenchWake.chars / 4),
      memtree_real_global_wake_tokens: mtRealGlobalWake ? Math.round(mtRealGlobalWake.chars / 4) : null,
      memtree_real_project_wake_tokens: mtRealProjWake ? Math.round(mtRealProjWake.chars / 4) : null,
      mempalace_wake_ms: Number(mpWake.ms.toFixed(1)),
      mempalace_wake_tokens: Math.round(mpWake.chars / 4),
    },
    writes_ms: {
      memtree_inbox_cli: Number(mtInbox.ms.toFixed(1)),
      memtree_add_cli: Number(mtAdd.ms.toFixed(1)),
      memtree_full_rebuild: Number(rebuild.ms.toFixed(1)),
    },
  };

  console.log("\n=== FAIR BENCHMARK JSON ===");
  console.log(JSON.stringify(summary, null, 2));

  fs.rmSync(BENCH_VAULT, { recursive: true, force: true });
}

main();
