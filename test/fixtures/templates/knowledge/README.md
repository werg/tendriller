# Knowledge & AI Memory starter (`knowledge`)

A local-first, end-to-end encrypted AI knowledge base and memory store powered by **Chronolog `chronolog-db`** (`@app/memory` custom `chronolog:sqlite` reducer with built-in **FTS5** full-text search, **`sqlite-vec`** vector similarity, and Postgres-style write RLS via `chronolog/rls`).

## What it demonstrates

- **Zero external vector database:** Both `memories_fts` (`fts5`) and `memories_vec` (`vec0(embedding float[64])`) live directly inside Merkle-paged 4 KiB CAS pages synced peer-to-peer across browsers, local agents, and opt-in Hosted MCP.
- **100% offline hybrid search:** Built-in deterministic local feature-hashing embeddings (`embedTextLocal`) + Reciprocal Rank Fusion (RRF) combine BM25 lexical hits and vector nearest neighbors with zero API keys.
- **Pluggable agent embeddings:** An online local or hosted MCP agent can enrich any note with higher-quality embeddings via `upsertEmbedding`.
- **Write RLS:** Only the author (or explicitly granted peers in `memory_grants`) can update or delete a memory row.
- **A private side:** The `personal` topic is a declared key group (`template.json` `groups`): only the owner's devices hold its key, and agents are left out.
- **The page:** every memory opens at `#/memory/<id>` with its tags, who can read it, why it matched your search, and related memories by meaning; `#/edit/<id>` (or `#/edit/new`) edits it with tag and agent suggestions. The first saved memory sets up the index; there is no separate "initialize" step.

## Quick start

```sh
npm run page:new -- my-memory --template knowledge
npm run init -- my-memory
npm run deploy -- my-memory
```
