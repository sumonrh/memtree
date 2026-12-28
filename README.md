# MemTree (v0.3.0)

**Bio-inspired, ultra-lightweight, Git-syncable inter-project memory & project registry for AI coding agents** (Antigravity, Claude Code, OpenCode, Codex, Cursor, and any MCP client).

MemTree combines three biological distribution systems into one tiny local engine with **zero cloud APIs**, **zero heavy vector DBs**, and **zero mandatory CPU/GPU embeddings**:

- **Tree (Vascular):** `USER.md` + `MEMORY.md` (with 1-line project purposes & status) form the lightweight **Trunk**; each repository gets its own isolated Markdown **Branch** (`projects/<repo>/`) with a pinned **`PROJECT.md`** identity profile and auto-refreshed `GOAL.md` recent activity. Machine-local repo paths stay in gitignored `.index/local_paths.json` while `PROJECT.md` stores only a portable `repo_name`.
- **Private-Project Isolation:** Mark sensitive repos `visibility: private` to exclude them completely from `MEMORY.md` trunk, unscoped search, and cross-project wikilink expansion—visible only when explicitly scoped to that project or its `cwd`.
- **Digestive (Metabolic):** `< 1 ms` non-blocking `inbox/` capture + `memtree dream --scan` consolidation + **bidirectional manifest/git drift detection** (added/removed stack & tools, changed build/test commands, local skills, git HEAD) surfaced in `wake` and safely applicable via `memtree scan --apply` without overwriting curated fields.
- **Nervous System:** SQLite FTS5 (BM25) **Spinal Reflex** + **Hebbian** co-retrieval graph + `[[wikilink]]` 1-hop expansion + **single-source-of-truth canonical skills** (`skills/*.md` with `applies_to`, `path`, `trigger`, `version`, `last_verified`, `[STALE]` warnings) + unified status filtering (`active` vs `paused | archived | superseded`) + strict token budgets on both `search` and `wake`.
- **Automatic Session Awareness:** Includes a thin, zero-duplication **Antigravity `PreInvocation` wake hook** (`antigravity-plugin/`) that delegates directly to `memtree wake --cwd <workspace> --budget 600`.
- **Multi-Device Sync via Private GitHub:** Plain Markdown files (with JSON-encoded YAML 1.2 lists) are the source of truth; `.index/` is `.gitignored` and auto-rebuilds in seconds on any machine after `git pull`.

---

## Fair Head-to-Head Benchmark (v0.3.0 vs. ChromaDB + CPU MiniLM Memory)

Apples-to-apples comparison on **21,502 exported memories across 7 projects** (**19,455 unique cards** in MemTree after dropping 2,039 exact duplicates), comparing **single MCP server vs. single MCP server** (Warm MCP vs. Warm MCP, and Cold CLI vs. Cold CLI):

| Metric | MemTree `v0.3.0` | ChromaDB + CPU MiniLM | Improvement |
| :--- | ---: | ---: | :--- |
| **Single MCP Server RAM (Idle / Active)** | **25.7 MB / 29.3 MB** | 87.8 MB / 293.0 MB | **3.4× idle / 10.0× active less RAM** |
| **MCP Cold Initialize** | **52.9 ms** | 2,655.6 ms | **50.2× faster startup** |
| **Warm MCP Search (median / avg)** | **32.8 ms / 33.8 ms** | 83.6 ms / 589.2 ms | **2.6× median / 17.4× avg faster** |
| **Cold CLI Search (median)** | **125.5 ms** | 3,507.9 ms | **28.0× faster** |
| **Warm MCP Search Output Tokens (avg)** | **~714 tokens** | ~2,164 tokens | **67% fewer prompt tokens** |
| **Wake-up Latency** | **61.2 ms** | 3,196.5 ms | **52.2× faster** |
| **Wake-up Tokens (Real Vault, `--budget 600`)** | **~252 global / ~481 project-scoped** | ~891 tokens | **46%–72% fewer tokens** |
| **Git-Synced Disk Size** | **17.64 MB** (plain `.md`) | N/A (251.50 MB binary DB) | **14.3× smaller in Git** |
| **Total Local Disk Size** | **71.66 MB** (`17.64` MD + `54.02` `.gitignored` FTS5) | 251.50 MB | **3.5× smaller total** |
| **Full Index Rebuild (19.5k cards)** | **7.3 s** | Minutes on CPU | **Zero ML / GPU** |

---

## Quick Start & Tests

Requires [Bun](https://bun.sh) (`bun:sqlite` FTS5 and `bun test` are built in — zero npm dependencies).

```bash
# 1. Clone, test, & build standalone binary
git clone https://github.com/sumonrh/memtree.git
cd memtree
bun test        # runs automated test suite (profile parsing, privacy, skills, drift, budget, MCP, hook)
bun run build   # creates dist/memtree.exe (or run directly via `bun run src/cli.ts`)

# 2. Initialize your personal Markdown vault at ~/.memtree
./dist/memtree init

# 3. Bootstrap a pinned PROJECT.md from any repo manifest + git HEAD (<20 ms)
./dist/memtree scan /path/to/my-repo --init-profile

# 4. Pin canonical purpose, visibility, milestone, constraints, and next step (never overwritten by dream)
./dist/memtree profile --project my-repo \
  --purpose "Web dashboard for structural analysis" \
  --visibility public \
  --milestone "v1.0 beta" \
  --constraints "Never commit .env;Use SQLite WAL mode" \
  --next-step "Ship PDF export"

# 5. Register a canonical skill in skills/ mapped to projects
./dist/memtree add --project skills --type skill --title "Firebase Deploy" \
  --applies-to my-repo,other-app --path "skills/firebase/SKILL.md" \
  --trigger "When deploying hosting or cloud functions" --version "1.2" \
  --body "Always run emulator tests before firebase deploy."

# 6. Token-budgeted identity-first wake-up (auto-resolves branch from current directory)
./dist/memtree wake --cwd /path/to/my-repo --budget 600

# 7. Check for manifest/git drift (surfaces in wake) or safely apply manifest updates
./dist/memtree scan /path/to/my-repo
./dist/memtree scan /path/to/my-repo --apply

# 8. Dreams consolidation + drift scan
./dist/memtree dream --scan
```

---

## Connect to Antigravity, Claude Code, OpenCode, or Codex

### 1. MCP Server (`memtree mcp`)
```json
{
  "mcpServers": {
    "memtree": {
      "command": "/path/to/memtree/dist/memtree",
      "args": ["mcp"]
    }
  }
}
```

### Exposed MCP Tools (9)
- `memtree_wake` — Token-budgeted, identity-first wake-up (`USER.md` → `MEMORY.md` → pinned `PROJECT.md` → Drift Alerts → Mapped Canonical Skills → `GOAL.md`).
- `memtree_profile` — Create or partially update a pinned `PROJECT.md` profile (including `visibility: public | private` and `status: active | paused | archived`).
- `memtree_scan` — Zero-ML bidirectional manifest & git HEAD scanner (bootstrap, detect drift, or safely `--apply` manifest changes).
- `memtree_search` — Fast FTS5 BM25 + Hebbian/wikilink recall with visibility isolation, status filtering, staleness flags, and token budgets.
- `memtree_add` — Save a Markdown card (`decision | fix | goal | note | skill`) with `supersedes`, `applies_to`, `path`, `trigger`, `version`, `last_verified`.
- `memtree_read` — Read full Markdown card or profile by ID.
- `memtree_inbox` — Non-blocking capture into `inbox/queue.jsonl`.
- `memtree_dream` — Digest inbox, refresh `MEMORY.md` (excluding private projects) & `GOAL.md` (preserving `PROJECT.md`), optionally scan repos for drift, and rebuild `.index/memtree.sqlite3`.
- `memtree_status` — Show project branches, profiles, private counts, skills, Hebbian edges, and disk usage.

### 2. Automatic Session-Start Wake Hook (Antigravity)
Copy `antigravity-plugin/` to `~/.gemini/config/plugins/memtree/` and restart Antigravity. On turn 1 of every conversation, it delegates directly to `memtree wake --cwd <workspace> --budget 600` (disable anytime with `MEMTREE_DISABLE_HOOK=1`).

---

## Multi-Device Sync (Private GitHub Repo)

```bash
cd ~/.memtree
git init
git add .
git commit -m "init memtree vault"
gh repo create memtree-vault --private --source=. --push
```

On another machine:
```bash
git clone https://github.com/<you>/memtree-vault.git ~/.memtree
memtree index
```

## License

MIT
