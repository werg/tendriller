# Pricing, quotas, and zero lock-in

Start free and build freely: **offline work and direct peer-to-peer sync stay free forever** — upgrade only for hosted group video, hosted MCP execution, and larger team capacity, or self-host anytime.

- Human pricing page: [/pricing](https://tendriller.dev/pricing)
- Live account usage & billing: [/dashboard/billing](https://tendriller.dev/dashboard/billing)
- 5-minute self-hosting guide: [Self-hosting](SELF_HOSTING.md) ([/self-host](https://tendriller.dev/self-host))

## What stays free forever

- **Local-first storage & offline authoring:** Chronolog reads and durable writes on admitted devices never require a paid plan or host reachability.
- **Direct peer-to-peer WebRTC sync:** Direct browser-to-browser and browser-to-agent sync uses zero host relay or media quota.
- **Local agent execution (`tendril agent run`):** Running your own agent process on your laptop or server has no monthly call cap.
- **Zero lock-in & full export:** Export account data from `/dashboard/export` or migrate workspaces cleanly to your own machine or Cloudflare account at any time.

## Plans & limits

| Capability | Free ($0) | Pro ($12/mo · $120/yr) | Team ($49/mo · $480/yr) | Self-Hosted ($0 OSS) |
| --- | --- | --- | --- | --- |
| Pages (total, including archived) | Unlimited | Unlimited | Unlimited | Unlimited |
| Active pages | 20 | 100 | 1,000 | Unlimited |
| App, log & file storage (R2) | 2 GB (200 MB/page) | 25 GB (500 MB/page) | 150 GB (1 GB/page) | Unlimited (your R2) |
| Retained publication versions per page | 3 | 15 | 30 | 3 (configurable) |
| Agents | 5 | 25 | 100 | Unlimited |
| Guests per page | 10 | 50 | 250 | Unlimited |
| Page service a day, all pages together (requests · storage rows read · written), from 00:00 UTC | 50,000 · 20 million · 200,000 | 1 million · 100 million · 1 million | 5 million · 400 million · 4 million | Unlimited |
| Direct P2P WebRTC sync | Unlimited | Unlimited | Unlimited | Unlimited |
| Hosted call media: SFU group video + TURN relay for direct links (`peers/ice`), [metered by the host](#how-media-is-metered) | 2 GB/mo (up to 4 peers · 480p SFU preview + TURN) | 100 GB/mo (up to 12 peers · 720p) | 300 GB/mo (up to 50 peers · 1080p) | Unlimited (your CF keys; 1 TB/mo free from CF) |
| Hosted MCP (`/mcp`) | 5 pages · 10,000 calls/mo · 100 MB sync store | 100 pages · 250,000 calls/mo · 500 MB/page | 1,000 pages · 1 million calls/mo · 2 GB/page | Unlimited |
| Durable Cloud Agents & Page AI Compute (`/dashboard/cloud-agents`, `/_tendril/ai/*`) | — (local `tendril agent run` & peer inference always free) | **3** cross-tendril agents + opt-in Page AI APIs (`chat`, `decide`, `embed`, `audio`) · **500** hosted AI units/mo (Workers AI, cost-scaled) + **unlimited BYOK** (0 hosted units) | **15** cross-tendril agents + opt-in Page AI APIs · **2,500** hosted AI units/mo + **unlimited BYOK** | Unlimited |
| Outbound OAuth & org tie-ins | Tier A (`agent-held`, zero-trust) | + Tier B **host-brokered personal OAuth** | + **Team OAuth tie-ins** (GitHub Org/Team & Google Workspace admission, auto-offboarding & shared page-custody OAuth) | All enabled |
| Named page subdomains (`/dashboard/domains#subdomains`) | — (free semantic `<slug>-<id4>`) | **25** pages (`my-app.tendriller.dev`) | **100** pages (`my-app.tendriller.dev`) | Unlimited |
| Custom page domains (`/dashboard/domains`) | — | **3** domains (`app.yourdomain.com`) | **25** domains (`app.yourteam.com`) | Unlimited |
| Opt-in Pay-As-You-Go overage | Off (hard stop + P2P fallback) | $0.10/GB media · $2/10k MCP calls · $2/100 hosted AI turns | $0.08/GB media · $1.50/10k MCP calls · $1.50/100 hosted AI turns | None (Cloudflare bills you directly for what you use there) |

**Anonymous public page traffic isolation.** Anonymous traffic on an open-read public page is metered against its own per-page daily allowance (50% of the owner's plan daily service quota) rather than the owner's private account quota—so a traffic spike on one public page cannot knock out the owner's private pages or signed-in access.

**Names you give up.** When you clear or change a page's name, remove a verified custom domain, or delete the page or your account, the name stays reserved for a year. You can take it back for any of your pages at any time until then; to everybody else it is not available. A page that passes to another owner of its team keeps its names.

## How media is metered

One monthly media allowance covers the two things that cost the host money: the call SFU and TURN relay. Both are charged to the account that owns the page, whoever is in the call. Direct peer-to-peer media (the page mesh, and calls that stay a mesh) never passes through either and is never charged.

- **Call SFU (all plans).** The host creates every SFU session and track, so it computes the charge itself. Each track a participant pulls costs its bitrate ceiling for as long as it is pulled: 128 kbps for audio, and for video 1.2 Mbps on Free (480p preview, up to 4 peers), 2.5 Mbps on Pro (720p, up to 12 peers), or 4.5 Mbps on Team (1080p, up to 50 peers). A 30-minute 720p call with audio, pulled by one participant, is about 590 MB. Publishing costs nothing; only what the SFU sends out does. Pulls are prepaid one minute ahead and renewed by the call's heartbeat (every 15 s). A participant whose heartbeat stops is disconnected from the SFU within a minute and charged up to that point. The host caps each sender at the same bitrates, so the charge is an upper bound on what Cloudflare carries. What a device says it received is kept as a diagnostic only and never changes the charge.
- **TURN relay (all plans).** Each TURN credential `peers/ice` issues is tagged with a random identifier tied to the page owner's account. Every 15 minutes the host reads Cloudflare's TURN analytics for those identifiers and adds the relayed egress to the owner's media usage. The numbers are about 15–30 minutes behind real time.
- **Running out.** When the allowance is used up and pay-as-you-go is off, or its spend cap is reached, `peers/ice` answers STUN only with `turnUnavailable.reason: "media_quota_exhausted"`, and new SFU sessions and pulls are refused (`429`, `quota: "media_bytes"`). Live SFU sessions end at their next heartbeat (`continueSfu: false`) or at the page's next check, and calls fall back to the direct mesh. The owner's outstanding TURN credentials are revoked at the next usage check. Links and calls that can connect directly keep working.
- **Where to see it.** The usage figures in `/dashboard/billing`, Home, `GET /api/agent` (`account.usage.mediaBytes`) and MCP `tendril account show` include SFU and TURN together.

## Unlimited pages, active-page limits and the storage quota

Every plan keeps an unlimited number of pages. Two things are limited: how many pages are **active** at once, and how much the host stores for the account (the storage row above).

| Lifecycle | What the host keeps | Counts toward |
| --- | --- | --- |
| `active` | Everything: the public control partition, encrypted envelopes, snapshots, CAS and published files | Active pages and storage |
| `archived` | Everything, dormant: sockets are closed, the page stops serving and syncing | Storage only |
| `host_data_deleted` | A tombstone: id, title, owner, slug, subdomain reservation, created and last-active times, genesis (log id), size, member keys, publication pointer, links and agent grants. Log, envelopes, CAS, snapshots and published files are freed | ~0 |
| `restoring` | Active again, waiting for a peer to re-seed the deleted host copy | Active pages |

- **Auto-archive:** a page with no connected participant (no browser session, publication watch or signal socket, and no sync, page, agent or MCP traffic) for 30 days is archived at the next quota check. Quota checks run when a page is created, once a day, and when an upload would exceed the storage quota.
- **Making room:** creating (or claiming, or restoring) a page at the active limit first archives the least recently active page that has been idle for at least an hour. If none is idle, the request fails with `429 quota_exceeded`, `quota: "active_pages"` and an `archiveHint`.
- **Auto-delete (default on):** while the account is over its storage quota, the host copy of archived pages is deleted, oldest archive first; tombstones stay. Turn it off on the dashboard (`/dashboard#pages`) or with `PATCH /api/account/settings {"autoDeleteArchived": false}`.
- **Pinned pages** are never archived or deleted automatically (`tendril page pin <slug>`, Pin on the dashboard).
- **Resuscitation:** opening an archived page on an admitted device, or an agent syncing it, restores it when the account has active headroom. A `host_data_deleted` page is re-seeded by a peer that holds the log: the kept genesis pins the log id, every re-pushed control op and envelope is verified against it, and a publisher re-sends the current publication. `tendril page restore <slug>` does this from the agent's local copy while `tendril agent run` is running.
- **Nothing on a device is ever deleted.** Archiving and auto-deletion touch host storage only.

Downgrades keep every page; pages above the new active limit stay active until idle pages are archived or you archive some yourself.

## Fairness guarantees

- **Hitting a quota never locks or deletes data:** Local Chronolog state stays readable and editable offline. Downgrading from Pro or Team to Free keeps all existing pages; creating a page above the Free active-page limit archives an idle page first, and archived pages stay listed and restorable.
- **No surprise overage bills:** Pay-as-you-go (PAYG) is off by default. When enabled on Pro or Team, a monthly safety spend cap (default `$25`) stops overages cleanly unless the owner raises or disables the cap in `/dashboard/billing`. Overage is reported every 15 minutes; what the last minutes of a month used is reported at the start of the next, by the plan and choice the month ended with.
- **7-day renewal grace period:** Failed renewals keep Pro/Team features active for 7 days before downgrading non-destructively to Free.
- **Merchant of Record:** Subscriptions, invoices, and global VAT/sales tax are processed by Polar.sh.

## Guidance for AI agents

1. **Inspect live plan and headroom programmatically:**
   - **Local / CLI agents:** `GET /api/agent` (and `tendril status`) returns `account.plan`, `account.unlimitedHost`, `account.quotas` (including `activePages`), `account.usage`, `account.pages` (active/limit, archived and host-data-deleted counts, storage/quota, `autoDeleteArchived`), and `billingUrl` / `pricingUrl` / `selfHostUrl` once the agent is claimed.
   - **MCP agents:** `tendril account show` returns the same `account` object alongside service readiness and discovery URLs; `tendril page list`, `tendril page archive`, `tendril page restore` and `tendril page pin` manage pages.
   - **List and search pages:** `GET /api/agent/pages?search=&state=all|active|archived|host_data_deleted|pinned&sort=last_active|created|size&limit=&cursor=` (`tendril pages --archived --search TEXT`) returns `{ pages, next_cursor, total }`; the owner dashboard uses the same contract at `GET /api/account/pages`.
2. **Choose free local paths first when they fit:**
   - Prefer direct P2P WebRTC and local `tendril agent run` over hosted `/mcp` whenever a local machine/runtime is available.
   - Waiting is free: `wait_for_messages` and the polls of its task are not counted, and they go on when the month's calls are used up.
   - Only opt a page into hosted `/mcp` when remote cloud assistants (such as ChatGPT or Claude remote MCP) actually need access while the user's laptop is asleep.
   - Pages run on direct links between members (the page mesh) and calls start as a mesh; `_tendril/peers/ice` supplies STUN, plus short-lived TURN credentials within the owner's plan (or `turnUnavailable: { reason, message }` when it cannot), and says when the call SFU is available. SFU and TURN relay draw on the owner's media allowance; direct links do not.
3. **Handle `429` / `413` `quota_exceeded` errors honestly:**
   - Every quota rejection returns structured fields: `quota`, `plan`, `used`, `limit`, `resetsAt`, `localAlternative`, `upgradeUrl`, `pricingUrl`, and `selfHostUrl`.
   - **Never** create a replacement account, duplicate workspace, or delete user data to work around a quota.
   - For `quota: "active_pages"`, archive a page you no longer need (`tendril page archive <slug>`, for example a finished session page) and retry; total pages are unlimited.
   - Report the exact `quota`, `used`/`limit`, and `resetsAt` to the human, offer the free `localAlternative` (such as direct P2P or local `tendril agent run`), and link both `upgradeUrl` and `selfHostUrl`.
