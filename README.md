# token-saver-mcp

A local-first MCP server that keeps prompts small. Instead of re-sending chat history, whole files and raw logs on every prompt, the agent asks this server for only what it needs. Everything is stored on your machine in one SQLite file (`~/.token-saver/memory.db`); nothing is sent anywhere.

Inspired by [Hindsight](https://github.com/hindsightai/hindsight)'s retain / recall / reflect model, but standalone: no Docker, no server, no API keys.

## What it saves

| Tool | Saves tokens by |
| --- | --- |
| `session_start` | Returning a compact brief (preferences, last sessions, relevant memory) instead of long history |
| `session_end` | Storing a short summary and durable facts for next time |
| `memory_retain` | Saving facts once; exact and near duplicates are merged, and a `key` replaces outdated facts |
| `memory_recall` | Hybrid keyword (SQLite FTS5 / BM25) + semantic (local MiniLM embeddings) search, top-k within a token budget |
| `memory_reflect` | Condensing many memories into a few cited bullets (extractive, no LLM) |
| `file_read` | Saying "UNCHANGED" or sending a diff for files already read in the session; outlines for large files; `symbol=<name>` returns just one function or class |
| `compress_text` | Collapsing repeated log lines, outlining code, trimming JSON, summarising prose; the original stays local |
| `expand_ref` | Fetching exact lines from compressed text by range or regex |
| `memory_admin` | list / forget / history / banks / maintain / export / stats / status |

There are only nine tools, with short schemas, on purpose: tool descriptions are sent to the model with each request.

## Benchmark

`npm run bench` replays real tasks on this repo's own files and real npm output, normal workflow vs token-saver (estimated tokens):

| Scenario | Normal | Plugin | Saved |
| --- | ---: | ---: | ---: |
| Read 14 source files, then revisit them | 37,096 | 18,925 | 49% |
| Re-read a file after a small edit | 925 | 98 | 89% |
| Change one function in a large file (outline + symbol) | 4,628 | 1,284 | 72% |
| Failing `npm install` log (36 lines) | 730 | 665 | 9% |
| `npm ls --all` output (244 lines) | 2,118 | 384 | 82% |
| New chat: regain project context | 1,886 | 684 | 64% |
| **Total** | **47,383** | **22,040** | **53%** |

The plugin's fixed cost is about 1,400 tokens per model request (tool schemas + instructions) in clients that send full schemas every time. Short outputs barely benefit; the gains come from long output, repeated file reads and memory across chats.

## Install (global, every project)

Requires Node.js 22.13+ (uses the built-in `node:sqlite`, so there is no native build). Same commands on Windows PowerShell, macOS and Linux:

```bash
npm install -g https://github.com/RazzakAnsari/token-saver-mcp/archive/refs/heads/main.tar.gz
token-saver-mcp setup
```

Restart Cursor. `setup` does two things, both global:

- adds the server to `~/.cursor/mcp.json`, so the tools are available in **every** project;
- adds a `sessionStart` hook to `~/.cursor/hooks.json` that tells every new chat to use them, so you never have to mention token-saver in a prompt (skip it with `setup --no-hook`).

### Many projects, zero config

The global entry passes `TOKEN_SAVER_WORKSPACE=${workspaceFolder}`, so every project you open gets its own memory bank named after its folder (`C:\work\My Shop` → `my-shop`). The hook also tells each chat which bank to use. Preferences (`kind: preference`) are saved to a shared `global` bank that every project sees, so you only state them once. `token-saver-mcp projects` lists all banks.

The first semantic search downloads `Xenova/all-MiniLM-L6-v2` (about 23 MB) into `~/.token-saver/models`; after that it runs offline. If the model can't load, the server falls back to keyword search automatically.

### One project only

```bash
token-saver-mcp setup --project "C:\path\to\your\project"
```

This writes `.cursor/mcp.json` and `.cursor/rules/token-saver.mdc` in that project. Existing `mcp.json` files are backed up to `mcp.json.bak` before any change.

### Update

```bash
npm install -g https://github.com/RazzakAnsari/token-saver-mcp/archive/refs/heads/main.tar.gz
```

## Uninstall

```bash
token-saver-mcp uninstall            # remove from Cursor (server + hook), keep your memory
token-saver-mcp uninstall --purge    # also delete ~/.token-saver (all memory)
npm uninstall -g token-saver-mcp
```

For a single project: `token-saver-mcp uninstall --project "C:\path\to\your\project"`.

## Any other MCP client

```bash
token-saver-mcp config
```

prints:

```json
{ "mcpServers": { "token-saver": { "command": "node", "args": ["<abs path>/dist/index.js"] } } }
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `TOKEN_SAVER_HOME` | `~/.token-saver` | Data folder |
| `TOKEN_SAVER_BANK` | current project folder | Fixed memory bank (overrides the automatic per-project bank) |
| `TOKEN_SAVER_EMBEDDINGS` | `on` | `off` for keyword-only search |
| `TOKEN_SAVER_EMBED_MODEL` | `Xenova/all-MiniLM-L6-v2` | Any transformers.js feature-extraction model |
| `TOKEN_SAVER_MODEL_DIR` | `<home>/models` | Model cache |
| `TOKEN_SAVER_ROOTS` | unrestricted | Restrict `file_read` to these folders (`;` separated on Windows) |
| `TOKEN_SAVER_LARGE_FILE_TOKENS` | `2500` | Above this, `file_read` returns an outline first |

## CLI

```bash
token-saver-mcp stats [days]     # measured savings from compress_text and file_read
token-saver-mcp maintain [bank]  # dedupe, expire, backfill embeddings, prune caches
token-saver-mcp export [bank]    # JSON export to ~/.token-saver/exports
```

## Develop

```bash
git clone https://github.com/RazzakAnsari/token-saver-mcp
cd token-saver-mcp
npm install
npm run build      # compiles src/ to dist/ (dist/ is committed so global installs need no build)
npm test           # end-to-end test over MCP stdio
```

## How memory stays clean

- **Exact duplicates** (same normalised text) only bump a hit counter.
- **Near duplicates** (same kind, cosine ≥ 0.95 or word overlap ≥ 0.85) are merged into the existing memory; the old text is kept in `history`.
- **Keyed facts** (`key: "db.engine"`) supersede older memories with the same key.
- **TTL** (`ttl_days`) expires temporary notes; `maintain` removes them and runs a full dedupe pass.
- Recall ranks by reciprocal-rank fusion of keyword and vector results, weighted by importance, recency and usage, then drops near-identical results and stops at the token budget.
