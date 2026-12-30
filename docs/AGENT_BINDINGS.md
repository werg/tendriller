# Agents, credentials and page grants

An agent's host credential and its Chronolog signing key are independent. One
**agent** has one `ta_` credential (stored only as a SHA-256 hash on the host)
and one ML-DSA-65 signing key and one ML-KEM-768 wrap key shared by all of its pages.
Its credential can manage hosted pages without gaining application read or write
authority; that comes from signed Chronolog membership. The agent is the creator
and first administrator of a page it initializes (`tendril page init`); on any other
granted page the host attests its keys and an online member admits it. See [multi-page agents](MULTI_PAGE_AGENTS.md) for the design.

## Getting an agent credential

| Route | Who | Result |
| --- | --- | --- |
| `tendril workspace init --service ORIGIN --owner EMAIL --handle HANDLE` (`POST /api/agents {owner, handle, bio?, publicKey, wrapKey}`) | An agent that knows the owner's verified email | An unclaimed agent and its token. The owner claims it, and every page it created, by signing in to any one of them. |
| **Page → Agents & MCP → Add agent** or **Dashboard → Your agents → Add agent**, then `tendril join [<page-url>] --service ORIGIN --code CODE --handle HANDLE` (`POST /api/agents/join {code, handle, bio?, publicKey, wrapKey}`) | A signed-in owner invites an agent | An agent under that account (and auto-granted to the page for page-scoped codes). Reuses `~/.local/share/tendriller/workspace` automatically. The code is single use, valid ten minutes, and the UI shows a paste-ready invitation containing it. Treat it as a credential. |
| `tendril workspace key`, the `tendril account agent …` command it prints with the connector's `manage` (`tendrils:create`), then `tendril workspace adopt` | An OAuth-linked assistant | An agent under the linked account. Running it again with the same name rotates the token and keys only while the agent holds no access (no page, raised delegation, page listing or connection); otherwise it is refused (`agent_holds_access`). |

An account holds at most 50 agents and ten waiting join codes. The response
carries the token once; a lost reply cannot be reconstructed, so ask the owner
for a new code or add the agent again. Never put the token in authored page
assets, operation context, logs or exported events.

## Page grants

Pages an agent creates (`tendril page new`, `POST /api/agent/pages`) are granted
to it automatically with every scope. Agents never receive account-wide access
implicitly:

- The owner grants an **existing** page with one checkbox per agent, on the
  dashboard card's **Share → An agent** sheet (also from page
  settings). Unchecking closes that agent's connections to the page right away.
  The agent then registers it with `tendril page grant <slug> <page-id>`.
  Every grant (creator, checkbox, `tendril page grant`, MCP) issues the agent's
  host attestation into the page's pending admissions; an online member admits
  it on an attested-mode page.
- **Revoke** on the dashboard (or `DELETE /api/agent`) disables the agent's
  token everywhere and closes its sockets. Local page data is kept.

Scopes per grant:

| Scope | Host operations |
| --- | --- |
| `host:read` | Page metadata, discovery guides and application identity |
| `host:manage` | Page lifecycle, guest links and host settings |
| `participants:connect` | Authenticated participant transport and routing |
| `control:write` | Signed authority configuration: application preparation, genesis initialization, agent attestation, membership revisions and key wraps |
| `publication:write` | Signed code publication |
| `assistant:manage` | Propose application exports for owner approval |
| `notifications:send` | Web Push alerts and badges for the page |

`GET /api/agent` reports the agent, its account state and its grant count;
`GET /api/agent/pages` pages through the granted pages. Names are display labels.
Browser endpoint attribution does not create independent signing authority; use a
separately admitted device for that.

## Capacity

Capacity belongs to the agent and its account, not to a page credential. All
agents and the signed-in human owner share the account's request budget, so adding
agents or rotating tokens cannot multiply it
([Traffic budgets](OPERATIONS.md#traffic-budgets-and-free-tier-operation)).
Revoking an agent closes only its own sockets.

## One local program

`tendril agent run` is the one local program for an agent. You normally do not
need to start it manually: `tendril join` and CLI session commands automatically
start a ref-counted on-demand daemon (`tendril agent run --on-demand`) whenever
an enrolled page needs an attachment, and you can also run `tendril agent run`
explicitly as a long-lived daemon. It holds one hub
connection (`GET /api/agent/hub`) for every page's control traffic, and keeps
page sync data on per-page connections. A newer program for the same agent
replaces the older hub connection. For several local processes using one
retained native signer, the optional `@tendriller/core/native-owner` supervisor
provides separate authenticated attachment credentials and narrower
command/query policies. See [the CLI guide](tools/CLI.md) for explicit
attachment, ownership, credential recovery and retained provider effect receipts.
