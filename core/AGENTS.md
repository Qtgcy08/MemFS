# AGENTS.md

**MemFS** — Simple cross-process file lock, stdio/SSE MCP. Knowledge graph with filesystem-inspired data model.

**Stack:** Node.js 22+ ES Modules | MCP SDK 1.29.0 | Zod | Fuse.js 7.1.0 | Pure JS BM25

## Entrypoint & Tools

- `core/index.js` (~2300 lines) contains everything: `KnowledgeGraphManager`, `gitSync` object, 18 MCP tool handlers, all utilities. No framework, no codegen.
- Tools: `getConsole` `createEntity` `createRelation` `addObservation` `deleteEntity` `deleteRelation` `unlinkObservation` `recycleObservation` `getOrphanObservation` `readNode` `readObservation` `listNode` `listGraph` `searchNode` `updateNode` `updateObservation` `howWork`
- `analyzeDuplicates` (optional, `--duplicates` flag): BM25 mean-similarity dedup tool. Default threshold 0.8 (normalized).
- `howWork` returns `SKILL.md` at the skill root (lazy-loaded, one level above `core/`)
- `**XX**` in text fields → BM25 ×1.5 weighted atomic token, transparent to search
- Field weights: name 5.0, entityType 2.5, definition 2.5, definitionSource 1.5, observation 1.0
- Tool registration uses `server.registerTool(name, { inputSchema: {...} }, handler)` (older SDK pattern)

## Search Modules (src/tfidf/)

| File | Role |
|------|------|
| `hybridSearchService.js` | Orchestrator — BM25 + Fuse fusion, field weights |
| `bm25Search.js` | Pure JS BM25 with n-gram (2/3/4) tokenization |
| `fuseSearch.js` | Fuse.js 7.1.0 wrapper |
| `traditionalSearch.js` | Legacy keyword fallback (`legacyGrep` mode) |
| `searchIntegrator.js` | Routes to hybrid/traditional search, hosts `analyzeDuplicates()` |
| `dedupWorker.js` | Worker thread module for dedup (parallel compute) |

### Index rebuild scheduling (`searchIntegrator.js`)

`rebuildIndex()` never blocks: it flips `isIndexed` off and re-arms a *trailing*
timer (`INDEX_REBUILD_IDLE_MS = 500`, capped by `INDEX_REBUILD_MAX_DELAY_MS = 5000`),
so N writes inside one tool call cost **one** full BM25+Fuse rebuild instead of N.
`_indexGeneration` is bumped by every mutation: a build that started before a write
finishes stale and must not set `isIndexed = true` (it re-arms instead).
`_buildPromise` makes concurrent `ensureIndex()` callers share a single build.
Correctness never depends on the timer firing — `searchNode()` awaits `ensureIndex()`
before searching, so a stale index is never served.

## CLI Args (args > env)

| Arg | Env fallback | Description |
|-----|-------------|-------------|
| `--memory-dir <path>` | `MEMORY_DIR` | Data directory (default: `~/.memory`) |
| `--git-autocommit` | `GITAUTOCOMMIT=true` | Enable git auto-commit |
| `--mode sse` | — | Legacy SSE HTTP mode (`/sse` + `/message`) |
| `--mode http` | — | Streamable HTTP mode (`/mcp`) |
| `--mode both` | — | SSE + Streamable HTTP coexisting on one port |
| `--port <n>` | — | SSE port (default 3100) |
| `--token <str>` | — | SSE auth token |
| `--duplicates` | — | Enable analyzeDuplicates tool (optional) |
| `--autogc <N>` | — | Check `git gc --auto` every N commits (default: off; bare `--autogc` uses 20) |

## Model

Three JSONL types: `entity` (with `observationIds`), `observation` (shared inode table, hard-link semantics), `relation` (from→to→relationType).
- `createdAt`/`updatedAt`: stored as `{utc, timezone}`, API formats to `"YYYY-MM-DD HH:mm:ss IANA"`
- Observations are copy-on-write; duplicates by content share a single ID
- `createRelation` filters exact duplicates by (from, to, relationType) triple at API level
- MEMORY_DIR must be a directory path (not file path); server reads `memory.jsonl` inside it

## Concurrency

File lock via `fs.mkdir` atomicity (`.memory.lock/` + `info` PID file). Cross-process safe, works on Linux/macOS/Windows.
- Same-process: Promise queue serializes within one Node.js instance
- Cross-process: `mkdir` based exclusive lock, 10×300ms retry
- Stale lock: auto-stolen if >10s old and owner PID dead
- Lock auto-cleaned on SIGINT/SIGTERM/SIGHUP/exit

## gitSync

`gitSync` is a module-level object (not a class), created at `core/index.js:137`.
- `gcThreshold: 0`, `gcCounter: 0`, `gcRunning: false` — fire-and-forget `git gc --auto` counter
- The commit counter is only a check cadence: git packs on loose objects, not on commits; `runGc()` calls `git -c gc.auto=1000 gc --auto` and logs the loose count before/after, so the threshold travels with the code
- Auto-gc does not block the mutation pipeline; `execFileSafe(...)` is not awaited

## Code Conventions

4 spaces, single quotes, semicolons, max 100 chars/line. Classes PascalCase, functions camelCase, MCP tools snake_case. `console.error()` prefixes: `[Git]` `[MCP Server]` `[Stats]`. No `as any` or `@ts-ignore`.

Version: `const { version: VERSION } = require('./package.json')` (line 15). No hardcoded copy.

MCP tool response pattern — always `jsonContent` alongside `content[0].text`:
```javascript
return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
         jsonContent: result };
```

## Testing

```bash
# Full suite (29 tests, skips SSE by default)
MEMORY_DIR=core/test_cache node core/tests/test_mcp_full.mjs

# SSE tests (opt-in)
TEST_SSE=true MEMORY_DIR=core/test_cache node core/tests/test_mcp_full.mjs

# analyzeDuplicates (standalone, no MEMORY_DIR needed)
node core/tests/test_mcp_dedup.mjs

# Hybrid search
MEMORY_DIR=core/test_cache node core/tests/test_mcp_hybrid_search.mjs

# legacyGrep observation visibility (standalone, self-contained fixture)
# Guards: head-slice regression — appended observations must be matchable, and
# the per-call maxObservationsPerEntity must be honored on the traditional path
node core/tests/test_mcp_legacy_grep.mjs

# Streamable HTTP / coexistence (spawns real servers: --mode both/http/sse)
node core/tests/test_mcp_streamable_http.mjs

# External write awareness (multi-instance shared JSONL, mtime-based reload)
node core/tests/test_mcp_external_write.mjs

# Git sync scenarios (standalone)
node core/tests/test_gitsync.mjs

# Coalesced index rebuild (standalone, no MEMORY_DIR needed)
# Guards: N writes in one tool call -> 1 rebuild; a write during a build must not
# let the stale build mark the index ready; concurrent ensureIndex() shares one
# build; updateObservation pays a single save/commit per batch
node core/tests/test_index_rebuild_coalesce.mjs

# Fast syntax check
node --check core/index.js
node --check core/src/tfidf/bm25Search.js
```

Quirks:
- SSE test spawns a real HTTP subprocess, skipped unless `TEST_SSE=true`
- `core/test_cache/` is its own git repo, used as fixture for git tests; also in `.gitignore`
- `core/mcp-client.js` is the authoritative version; `core/test_cache/mcp-client.js` is a copy that must be kept in sync
- Dedup and gitsync tests are standalone (no MEMORY_DIR required) — they pre-write JSONL directly or use in-memory fixtures
- `test_cache/` is gitignored — changes there won't appear in `git status`

## Branches

- `dev` — working branch (was 28 commits behind `master`; fast-forwarded to it, no unique commits lost)
- `master` — stable releases (v3.8.3, fast-forwarded from origin)
- `legacy` — v1.3.0 archive
