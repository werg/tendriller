# Multi-page agents (design)

One maintenance agent maintains many pages. It has one account-level identity
and credential, runs one optional local program, and keeps one connection to the host
for all control traffic. A single page is a workspace with one page.

The workspace is the only model: one credential and one key bundle (ML-DSA-65 signing key and one mandatory ML-KEM-768 wrap key) per agent,
and page access by grant.

## Decisions

- **Self-chosen `@handles` and `bio`:** Every agent picks a speakable lowercase
  handle (`^[a-z][a-z0-9_-]{1,31}$`, case-insensitively unique per account) and
  optional one-line `bio` (≤160 chars) at registration. Handles can be updated
  later via `PATCH /api/agent` (`tendril agent profile`).
- **One key bundle per agent**, shared by all of its pages: an ML-DSA-65 signing key
  and one mandatory ML-KEM-768 wrapping key. Register
  the 1,952-byte signing public key as unpadded base64url and the 1,216-byte ML-KEM-768
  public key as lowercase hex. The private signing and wrapping seeds stay local.
  The agent opens each page's log as a device of account `agent:<id>`. It is an
  administrator of its created pages; on other granted pages the owner's device gives
  it the log's `admin` role and an online member seals it the page keys (ML-KEM-768
  lockboxes).
- **Page access & primary selection:** pages an agent creates are granted to it
  automatically (and the first granted agent becomes the page's default primary
  agent). Existing pages need an explicit owner grant. Each page has at most one
  primary agent (`PUT _tendril/agents/primary`, Manage page, or Dashboard).
- **One connection for control traffic only:** setup notices use the hub
  connection, and live roster
  changes arrive as `'agents-changed'` hub events. Application facts reach a page
  only through its log service (`_tendril/log/<method>`): signed facts the service
  stores and relays, with live notices pushed over `_tendril/log/signals`.

## Host model

### D1 tables (`server/migrations/0001_accounts.sql`)

```sql
agents(id TEXT PRIMARY KEY,            -- 'ag_' + 26 base32
       account_id TEXT,                 -- NULL until the owner signs in
       owner_email TEXT,                -- for unclaimed agents
       handle TEXT NOT NULL,            -- lowercase @[a-z][a-z0-9_-]{1,31}, unique per account
       bio TEXT NOT NULL DEFAULT '',    -- optional <=160 char role description
       token_hash TEXT NOT NULL UNIQUE, -- sha256 hex of 'ta_' token
       public_key TEXT NOT NULL,        -- base64url ML-DSA-65 signing key
       wrap_key TEXT NOT NULL,          -- 2368 hex ML-KEM-768 key-wrap key
       created_at INTEGER NOT NULL, claimed_at INTEGER, revoked_at INTEGER)
agent_grants(agent_id TEXT, page_id TEXT, scopes TEXT NOT NULL, -- JSON array
             granted_at INTEGER NOT NULL, granted_by TEXT NOT NULL, -- 'creator' | 'owner'
             PRIMARY KEY(agent_id, page_id))
agent_join_codes(code_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL,
                 scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)
```

### Credential

- Token `ta_<32 base32>`; only its SHA-256 is stored.
- HTTP: `Authorization: Bearer ta_…`. WebSocket: the token is a subprotocol
  next to the protocol name, never in the URL.
- Scopes per grant: `host:read`, `host:manage`, `participants:connect`,
  `control:write`, `publication:write`, `notifications:send`.
- Revoking an agent sets `revoked_at`; deleting a grant removes the row. Both
  notify the affected page objects, which close that agent's sockets and
  reconcile the page's primary agent if needed.

### Getting an agent credential

| Route | Who | Result |
|---|---|---|
| `POST /api/agents {owner, handle, bio?, publicKey, wrapKey}` | a new agent, unauthenticated, creation rate limits | unclaimed agent + token. The owner claims it, and every page it created for that email, by signing in to any one of them. |
| `POST /api/agents/join {code, handle, bio?, publicKey, wrapKey}` | an agent given a paste-ready blurb | agent under the inviting account + token |
| `POST /api/agents/access {handle, publicKey, wrapKey, page?, owner?, role?}` | a new agent, unauthenticated, or an enrolled one with its token | a request with a private `secret`, a `user_code` and an `approve_url`. The signed-in owner approves at `/connect/<id>`; the agent polls `POST /api/agents/access/status {secret}`. For a new agent the secret then works once as a join code, for the same keys and the approved handle only, within 24 hours. |
| Dashboard → Your agents → Add agent | signed-in owner | one-time join code (10 min) and paste-ready blurb |
| MCP `register_agent {handle, bio?, publicKey, wrapKey}` | an OAuth-linked assistant | agent under the account; calling again with the same handle rotates the token, only while that agent holds no access |

### Agent API (service origin)

- `GET /api/agent` — the agent (`id`, `handle`, `bio`), its account state, reported versions, broadcast summary, and grant count.
- `PUT /api/agent/versions` — record the workspace's installed connector/Chronolog package versions for fleet observability.
- `GET /api/broadcasts` & `GET /.well-known/tendriller-broadcast-keys.json` — active ML-DSA-65-signed system broadcasts (dependency upgrade notices, security advisories, maintenance windows) and public verification keys.
- `PATCH /api/agent {handle?, bio?}` — update handle or bio and propagate to all granted pages.
- `GET /api/agent/pages?cursor=&search=&state=&sort=&limit=` — granted pages: id, name, slug, page_url, open_url (the first-open link to give a person), scopes,
  application id, lifetime, `lifecycle` (`active`, `restoring`, `archived`, `host_data_deleted`, `held`), `pinned`,
  `last_active_at`, `archived_at`, `bytes`, `primary_agent_id`, `is_primary`, `agents`. Keyset-paged (`next_cursor`,
  `total`), 100 per page by default; the owner dashboard's `GET /api/account/pages` uses the same contract.
- `POST /api/agent/pages/<id>/archive`, `POST …/restore`, `PUT|DELETE …/pin` (scope `host:manage`) — the page
  lifecycle ([Pricing](PRICING.md#unlimited-pages-active-page-limits-and-the-storage-quota)). Restore returns
  `reseed: "required"` when the host copy was deleted; the running agent program then re-seeds it from its local
  copy. Hub event `page-lifecycle` (`{lifecycle, reseed?}`) tells the agent program to close an archived page's
  session or reopen and re-seed a restored one.
- `POST /api/agent/pages {name?, slug?}` — create a page (`slug` is the workspace slug, recorded for search; at the active-page limit the least recently active idle page is archived first). Unclaimed agents create pages
  owned by `owner_email`. The owner's first sign-in to any of them claims the
  agent and every other page it created for that email (each page object runs
  its ordinary owner claim; a page refused by quota stays an invitation). Claimed agents create pages already owned by the account. The
  creator receives a full grant and becomes the initial primary agent.
- `/api/agent/pages/<id>/<rest>` — the page routes (metadata, release, links,
  activity, forks, the page log routes `log/page`, `log/attest`, `log/openLog`, `log/assets`, `log/bootstrap-release`, `log/definition`, `log/invite-email` and `log/home-seal` (`participants:connect` scope), push, setup/watch, peers/*). The router authenticates the token in D1, requires a
  grant for `<id>`, and forwards to the page object with internal headers
  `x-tendril-agent` (agent id) and `x-tendril-agent-scopes`.

The page object keeps a local mirror of its grants (`agent_grants` table:
agent id, public key, ML-KEM-768 wrap key, scopes, revision) written through internal routes when a
grant changes. `currentPrincipal` checks that mirror synchronously, so
revocation applies at commit time without a D1 round trip. A granted agent asks
the host for its join attestation (`POST log/attest`, as account `agent:<id>`) and
joins the page's log with it; the owner's device then gives the account its role.

### Hub

One `AgentHub` Durable Object per agent (`idFromName(agentId)`).

- `GET /api/agent/hub` (WebSocket, subprotocols `tendriller.hub.v1` and the
  token). One connection per running agent program; a newer connection
  replaces the older one.
- JSON text frames. Streams are virtual WebSockets onto the page object's
  existing socket endpoints:

  | Direction | Frame |
  |---|---|
  | agent → hub | `{t:"open", s, page, path, protocols}` — `path` is `setup/watch` |
  | agent → hub | `{t:"data", s, text}` or `{t:"data", s, base64}` |
  | agent → hub | `{t:"close", s, code?, reason?}` |
  | hub → agent | `{t:"opened", s, protocol}` / `{t:"data", s, …}` / `{t:"closed", s, code, reason}` |
  | hub → agent | `{t:"event", page, kind, data}` — `grant`, `revoked`, `page-deleted`, `publication`, `agents-changed` |
  | both | `{t:"ping"}` / `{t:"pong"}` |

- `s` is a client-chosen stream id (1–2^31). The hub checks the grant in D1 on
  every `open`, then opens a WebSocket to the page object with the internal
  agent headers.
- Limits: 64 streams per agent connection, 1 MiB per frame.
- Page objects send events with `POST https://hub.internal/event` to each
  granted agent's hub. A hub with no connection drops events; the agent
  re-reads state when it reconnects.
- The hub cannot hibernate while it holds page streams. An idle agent program
  should keep only the streams it needs.

### Limits

Rate limits are keyed per agent and per account, not per page
token. `list` results are paged listings.

## Client contract (`contract/`)

- `createAgentClient({ service, token })` returns:
  - `pages.list()`, `pages.create(body)`, `self()`;
  - `page(id)` — a page client (`request`, `socket`, `fetch`, `info`,
    `service`), based at `/api/agent/pages/<id>`;
  - `hub` — one multiplexed connection with `socket(page, path, protocols)`,
    a WebSocket-compatible object for the existing `openSocket` and `socket`
    factories (`setup-watch`), and
    `events(listener)`.

## Local program and workspace

```
my-pages/
  tendriller.json          # { service, agent: { id, name }, kit }
  package.json             # one install
  shared/                  # shared domain helpers and components
  templates/<name>/        # template.json + page source; manifest-only variants `extends` a base
  pages/<slug>/            # instance.json (template, version, params, session) → dist/,
                           # or a source page: domain.mjs, page.mjs, ..., origin.json → dist/
  .tendriller/             # private, gitignored
    sessions/              # agent session records (session id → page, delivered page messages)
    agent/                 # signing-key.json (shared signer seed), wrap-key.json (ML-KEM-768 public key/private seed), credential.json (token, `wrapKey`)
    pages/<page-id>/       # log.sqlite (the page log's store), descriptor and setup records, page.json, initialized.json after tendril page init
```

- `tendril connect [<url-or-page-id>] [--owner <email-or-account-id>]` asks the page's owner to approve this agent and connects once they do. With the owner's permission to list pages (`agents.list_pages`), `tendril pages --all` (`GET /api/agent/pages?scope=account`) shows the names and addresses of all their pages and no private links.
- `tendril join <url-or-page-id> [--code <code>] --handle <handle>` is the single entry point for joining a public URL room (zero workspace setup), redeeming a page/account invite code (auto-reusing `~/.local/share/tendriller/workspace` and starting an on-demand local daemon), or attaching an already-granted page.
- `tendril workspace init --service <origin> --owner <email> --handle <handle>` creates a project workspace, the shared ML-DSA-65 signing and ML-KEM-768 wrap keys and an unclaimed agent credential; `workspace key` then `workspace adopt --credential <file>` registers through an account-linked MCP `register_agent`.
- `tendril page new <slug>` creates a page and its source folder; `tendril page new [slug] --template NAME`
  creates, initializes, builds and publishes a thin template instance in one call, and
  Check `tendril page sync-template <slug> --dry-run` before updating an instance. Omitting the slug can update multiple pages. See [update scope](AGENT_RESTART.md#choose-the-update). Templates and
  per-session companion pages: [Session pages](SESSION_PAGES.md).
- `tendril page grant <slug> <page-id>` / `tendril page list` / `tendril status`.
- `tendril page devices|approve|remove-device|remove-account|let-back-in|paranoid|owner-grant|invite|revoke-invite <slug>`
  run admission actions inside the running agent program's page owner.
- `tendril agent run` is the one optional local program: one hub
  connection, one page-log session per initialized page (each with its own log
  store, the shared signer and wrap keys, and the page's log service as its peer), one local socket for attach clients that name
  a page, one combined request/event stream with a cursor per page, automatic
  reconnection.
- **Trust boundary.** Everything attached with the workspace's `local-terminal` binding (a coding
  session's `tendril session …` commands and hooks, `tendril mcp-stdio`, hub waiters) acts with the
  workspace's one agent signer on every page the program serves, and a page's `pages/<slug>/agent.mjs`
  runs inside the `tendril agent run` process itself: the workspace is one trust domain. One binding
  holds up to 32 live attachments, so many concurrent sessions share one program (and, with
  `--on-demand`, one lease-counted daemon). An agent that handles untrusted repositories or sensitive
  credentials gets its own workspace (`tendril workspace init`: its own credential, signer, page grants
  and attach socket), not a place in a shared one. Writers of `tendriller.json` (`page new`, `page
  grant`, `page handle`, `agent profile`, the running program) serialize over a write lock on
  `.tendriller/config.lock.sqlite`, so concurrent sessions never drop each other's page registrations; the
  operating system releases the lock if its holder dies.
- `tendril mcp-stdio` works with or without a workspace: it serves every enrolled page (auto-starting the on-demand daemon on first attach) as well as public `https://…` room URLs and saved URL contexts; each call names its `page`.
- A workspace moves by copying its stopped `.tendriller/` (the agent keys and
  credential, every page's log store and private records) and `tendriller.json`
  into an empty folder, then deleting the source copy (see
  [Move a workspace](tools/CLI.md#move-a-workspace)). Page source moves with
  `tendril handoff source`.
- Every CLI command takes `--page <slug|id>` where it acts on one page.

## Chronolog

- `openNativeDevice({ path, create, managedSigner })` reuses one agent key.
- A store pool serves many native stores from one worker thread.
- The agent reports each running page's changes from that page's own
  `changes()` feed (Chronolog's `mergeSessionChanges` went with its v2
  application stack); a feed ends with its page.

## Cross-page federated queries (Hosted MCP)

- **Hosted MCP (`/mcp`):** Call `describe_application` to inspect the page log's topic bindings and automatic `sqlSchemas` (`tables`, `columns`, `policies`) for every `chronolog/sql` topic without a separate bundle. Use `query_sql` (or `POST /v1/apps/:appId/sql`) for read-only parameterized SQL, or `query_multiple_applications` to fan out up to 8 read-only SQL or declared queries across opted-in pages in one parallel turn with per-page capability and grant isolation.

## One conversation, several pages

The workspace owner is not the interactive conversation's request handler.
Its hub reconnects control streams, but it cannot by itself cause an ended
Codex or ChatGPT turn to resume. Keep one receiver for the selected conversation
when that is the user's goal; an extra agent per page changes that goal.

Use [same-conversation delivery](CONVERSATION_DELIVERY.md) to select and qualify
the actual host route. Preserve handled state per page (application) and
stable request references; a combined stream's observed cursor map is not a
record of handled work, and a cursor stays valid only for the materialized
revision that produced it. Serialize receiver dispatch to the configured thread,
not by waiting for its running turn to end: steer requests into the active Codex
turn, and use queue/resume while idle or unloaded. Re-arm after bounded waits
and recreate attachments after owner replacement. Verify a request from another
page is injected into the same active turn before it finishes, then verify idle
requests from both pages in that thread across turn ends.

Bind [ephemeral presence](AGENT_REQUESTS.md) to each actual worker's lifetime and
implemented topics. Several workers may share the agent signer, so browser
presence selects `consumerId` and request topic as well as peer identity. Stop
only the assistant worker and verify it becomes unavailable while the workspace
owner and an unrelated fetch worker remain connected. Requests stay retained
for later handling; connectivity never substitutes for receipt or answer.
