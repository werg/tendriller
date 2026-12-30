# Acting for an account owner (Agent Delegation)

Tendriller uses one simple per-agent delegation setting (`scoped`, `review`, or `trusted`) and one unified action endpoint (`/api/agent/actions` + Hosted MCP `tendril account actions` and `tendril account action`) for all delegatable host operations — including destructive page, team, agent, sharing, domain, and external-connection actions.

## Delegation tiers

Each workspace agent (`agents.delegation`) and Hosted MCP authorization (`integration_oauth_grants.delegation`) has one of three tiers:

| Tier | Behavior |
| --- | --- |
| `scoped` *(default)* | Normal per-page `agent_grants` scopes apply. Any owner-level action proposed via `/api/agent/actions` goes through the singular approval bottleneck (`/review-agent/:id`). |
| `review` | Singular approval bottleneck: every action proposed via `/api/agent/actions` (or MCP `tendril account action`) creates a pending request with a one-click `reviewUrl`. |
| `trusted` | **Approval-free execution:** every delegatable host action executes immediately (including destructive ops like `page.delete`, `page.purge`, `team.delete`, `account.agent_revoke`, `page.display_link`, `page.guest_decision`, and `team.releases`). |

Separately from the tier, an owner can let an agent see the names and addresses of all their pages (when approving `tendril connect`). It gives no access to any page, and the owner can stop it at `/connect`.

### Human-rooted boundary (two rules)

1. **Monotonicity (no self-escalation):** Only the signed-in owner in a browser can raise an agent's delegation level (`POST /dashboard/agents/:id/delegation`, Home `Connected Agents`, `/review-agent/delegation`, or clicking **Approve and trust** on `/review-agent/:id`). An agent can only lower its own tier via `PATCH /api/agent/delegation` (`trusted → review → scoped`).
2. **Human-only operations:** Full account deletion (`/dashboard/delete`, `account/delete`), billing checkout / spend caps (`billing/*`), OAuth/WebAuthn login ceremonies, and unheld E2EE key groups (`agents: false`, `recovery-backup`, `guardians`) remain under human browser control.

## Checking and running actions

- List available actions and current delegation tier:
  - CLI: `tendril action list` (or `tendril team actions`)
  - HTTP: `GET /api/agent/actions`
  - MCP: `tendril account actions`
- Dry-run check (`allow`, `review`, or `blocked`):
  - CLI: `tendril action check page.delete --input '{"pageId":"aaaaaaaaaaaa"}'`
  - CLI (teams): `tendril team mount research notes my-notes --check`
  - HTTP: `POST /api/agent/actions/check`
- Execute (immediate when `trusted`, else HTTP `202` with `reviewUrl`):
  - CLI: `tendril action run page.delete --input '{"pageId":"aaaaaaaaaaaa"}'`
  - HTTP: `POST /api/agent/actions`
  - Poll pending request: `tendril action status <id>` or `GET /api/agent/actions/<id>`
- Self-downgrade delegation tier:
  - CLI: `tendril action delegation scoped`
  - HTTP: `PATCH /api/agent/delegation` with `{ "delegation": "scoped" | "review" }`

## Managing delegation

Open **Connected Agents** in Personal Home, or visit `/review-agent/delegation` on the service origin to inspect pending approvals and change any workspace agent or Hosted MCP grant between `scoped`, `review`, and `trusted`.
