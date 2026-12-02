# Knowledge & AI Memory starter (`knowledge`)

A local-first, end-to-end encrypted AI knowledge base and memory store powered by **Chronolog `chronolog-db`** (`@app/memory` custom `chronolog:sqlite` reducer with built-in **FTS5** full-text search, **`sqlite-vec`** vector similarity, and Postgres-style write RLS via `chronolog/rls`).

## What it demonstrates

- **Zero external vector database:** Both `memories_fts` (`fts5`) and `memories_vec` (`vec0(embedding float[64])`) live directly inside Merkle-paged 4 KiB CAS pages synced peer-to-peer across browsers, local agents, and opt-in Hosted MCP.
- **100% offline hybrid search:** Built-in deterministic local feature-hashing embeddings (`embedTextLocal`) + Reciprocal Rank Fusion (RRF) combine BM25 lexical hits and vector nearest neighbors with zero API keys.
- **Pluggable agent embeddings:** An online local or hosted MCP agent can enrich any note with higher-quality embeddings via `upsertEmbedding`.
- **Write RLS:** Only the author (or explicitly granted peers in `memory_grants`) can update or delete a memory row.
- **Per-row privacy with private circles:** The `groups` topic is a `chronolog/groups:privateGroups` registry. In the editor, "Who can read the details" offers each private circle this device is in (named by its people, e.g. "You and Maya"), and "Make a private circle" creates one from the people on the page: nobody types a key. The body is sealed to the circle (`shared/helpers/private-rows.mjs` over `session.groups`): every page member replicates the row, but only the circle's people can open the body. Titles and tags stay visible to the page, and the full-text index sees only the sealed cell. Manage circles from a memory's "Who can read it" section or with `tendril groups ... --registry groups`.
- **The page:** every memory opens at `#/memory/<id>` with its tags, who can read it, why it matched your search, and related memories by meaning; `#/edit/<id>` (or `#/edit/new`) edits it with tag and agent suggestions. The first saved memory sets up the index; there is no separate "initialize" step.

## Quick start

```sh
npm run page:new -- my-memory --template knowledge
npm run init -- my-memory
npm run deploy -- my-memory
```
