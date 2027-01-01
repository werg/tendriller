# Self-hosting Tendriller

You can run the whole service yourself in two ways. Both run the same released Worker, give every account unlimited quotas, and keep all pages and accounts across upgrades.

| | Your own machine | Your own Cloudflare account |
| --- | --- | --- |
| What runs it | One command, `tendril host`, on [workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source runtime | Workers, D1, R2 and Durable Objects |
| Needs | One Linux computer, two DNS names, Caddy | A paid Workers plan, `wrangler` |
| Data | One directory on your disk | Your Cloudflare account |
| Good for | A household, a team, an office network | Public traffic, many regions |

## On your own machine

No Cloudflare account, Docker or Node is needed: the standalone [`tendril` binary](tools/CLI.md#install) contains the command.

**1. Point two names at the machine.** The service has one name (`app.example.org`), and every page gets its own name under a second domain (`*.pages.example.org`). Pages run other people's code, so the page domain must not contain the service's name.

**2. Set it up.** The owner's password comes from standard input, so it stays out of your shell history:

```sh
tendril host init --origin https://app.example.org --pages pages.example.org --email you@example.org < password.txt
```

This downloads the current release and a pinned workerd, checks both against their hashes, makes the host's keys, and writes a `Caddyfile`. Everything is in `~/.local/share/tendriller/host` (choose another place with `--dir`).

**3. Run it, with Caddy in front.**

```sh
tendril host run
caddy run --config ~/.local/share/tendriller/host/Caddyfile
```

The service listens only on `127.0.0.1`. [Caddy](https://caddyserver.com) gets the certificates, one for each page when it is first visited. To start at boot, use [`deploy/tendriller-host.service`](https://github.com/werg/tendriller/blob/main/deploy/tendriller-host.service) for the host and Caddy's own service for Caddy.

If you use another proxy, it must set `CF-Connecting-IP` to the address the visitor connected from and replace any value the visitor sent: rate limits trust that header. It must also pass WebSockets through and keep the `Host` header.

### Settings and sign-in

```sh
tendril host set GITHUB_CLIENT_ID --value Iv1.0123456789abcdef
tendril host set GITHUB_CLIENT_SECRET < secret.txt      # a value from standard input is kept as a secret
tendril host set LOCAL_PASSWORD < new-password.txt      # the owner's password
tendril host status
```

A running host restarts with the new setting. If you edit `host.json` or `secrets.json` by hand and it cannot be used (broken JSON, a release that is not installed), the running host keeps its last good settings, and its log and `tendril host status` (`configError`) say what is wrong. The names are those the [Cloudflare setup](#3-publish-the-runtime-configure-secrets-and-deploy) uses. OAuth apps use the callback `https://app.example.org/auth/callback/github` (or `/google`).

### Upgrades

```sh
tendril upgrade          # the command itself
tendril host upgrade     # the service
```

An upgrade stops the service, copies the data directory to `backups/`, starts the new release and applies its [storage upgrades](OPERATIONS.md#storage-upgrades). If the new release does not start, the host goes back to the old one and the command says why. Pages keep the runtime they were published with. The last three copies are kept.

### Backups

Back up the whole host directory while the host is stopped. `data/` holds every page, account and file. `secrets.json` holds the host's attestation key, which every page checks when a new device joins: without it, new devices cannot join your existing pages. To go back to a copy, stop the host, put the copy in place of `data/`, and start the host again.

### Limits

- workerd's local storage is marked experimental. `tendril host` therefore pins one exact version, tests upgrades and sudden stops against it, and never changes it outside a `tendril` upgrade.
- It is tested on Linux (x64). The pinned workerd also has builds for Linux on ARM, macOS and Windows; those are not tested yet.
- One machine runs the service. There is no failover; a page's devices keep working offline and sync when it returns.
- Every write waits for the disk. On a slow or busy disk, creating a page takes noticeably longer.
- Cloud Agents and Page AI run here with your own provider keys. The included Workers AI models need Cloudflare: choosing one answers `workers_ai_unavailable`.
- Relayed calls (TURN, SFU) use Cloudflare's services and need those credentials. Without them, devices that cannot reach each other directly sync through the service.
- The service can call only public internet addresses, not other machines on your network.

## On Cloudflare

Tendriller runs on a single Cloudflare Worker with D1, R2, and SQLite-backed Durable Objects, and you pay Cloudflare directly.

### What it costs on your own Cloudflare account

- **Cloudflare Workers Paid ($5/month base):** Strongly recommended before serving hosted MCP or public traffic. Removes the Free plan’s 10 ms CPU ceiling (needed for QuickJS-NG and `sqlite-cas.wasm` in hosted MCP) and includes 10M Worker requests, 1M Durable Object requests, 400k GB-s DO duration, 25B D1/DO SQL reads, 50M writes, and 10 GB R2 storage with zero egress.
- **Cloudflare Realtime TURN (optional):** Includes **1,000 GB/month free** egress, then **$0.05/GB** egress (ingress is free).

### 1. Provision Worker, D1, R2, and domains

Requires Node 24+ and a Cloudflare account with your service and page domains active:

```sh
git clone https://github.com/werg/tendriller.git
cd tendriller
node scripts/fetch-artifacts.ts   # large files `npm ci` installs from
npm ci
npm run build

PRODUCTION_PUBLIC_BASE=https://app.yourdomain.com \
PRODUCTION_PAGE_BASE_DOMAIN=pages.yourdomain.com \
node scripts/provision.ts production --name my-tendriller --fresh
```

The page domain's Cloudflare zone is taken to be its last two labels; set `PRODUCTION_PAGE_ZONE` when it is not (`example.co.uk`). `BRAND_*` variables set for this command go into the config ([branding](#branding)).

### 2. Apply D1 migrations and set unlimited caps

```sh
npx wrangler d1 migrations apply ACCOUNTS --remote --config server/wrangler.my-tendriller.jsonc
npx wrangler d1 execute ACCOUNTS --remote --config server/wrangler.my-tendriller.jsonc \
  --command "UPDATE service_state SET mode='open', account_page_cap=NULL, account_resident_cap=NULL, account_storage_cap=NULL WHERE id=1"
```

When `service_state` caps are `NULL`, every account on your host automatically gets unlimited pages, residents, storage, workspace agents, guests, hosted MCP calls, and host relay time.

### 3. Publish the runtime, configure secrets and deploy

Copy the built runtime, and the speech model that voice input needs, into your R2 bucket. Run it again after every upgrade: pages keep the runtime they were published with.

```sh
node scripts/publish-runtime.ts --config server/wrangler.my-tendriller.jsonc
```

At minimum, configure your host attestation signing identity and one sign-in method (GitHub/Google OAuth, or single-owner passphrase `LOCAL_PASSWORD_HASH` + `LOCAL_OWNER_EMAIL`):

```sh
# Required: host attestation key (see docs/OPERATIONS.md)
npx wrangler secret put HOST_ATTESTATION_KEY --config server/wrangler.my-tendriller.jsonc

# Optional: Cloudflare Realtime TURN (NAT traversal for direct links, served by peers/ice)
npx wrangler secret put CF_TURN_KEY_ID --config server/wrangler.my-tendriller.jsonc
npx wrangler secret put CF_TURN_API_TOKEN --config server/wrangler.my-tendriller.jsonc
# TURN is metered from Cloudflare's TURN analytics: an API token with Account Analytics read
# (plus the CLOUDFLARE_ACCOUNT_ID var). Without it, TURN is served only to unlimited owners.
npx wrangler secret put CF_ANALYTICS_API_TOKEN --config server/wrangler.my-tendriller.jsonc

# Optional: Cloudflare Realtime SFU (calls larger than the direct video mesh, peers/sfu/*)
npx wrangler secret put CF_REALTIME_APP_ID --config server/wrangler.my-tendriller.jsonc
npx wrangler secret put CF_REALTIME_API_TOKEN --config server/wrangler.my-tendriller.jsonc

# The Worker that runs pages' shells for assistants, before the service that binds it. It has no address of its own
npx wrangler deploy --config server/wrangler.shell.jsonc --name my-tendriller-shell
npx wrangler deploy --config server/wrangler.my-tendriller.jsonc
```

To run without assistants' shells, take `services` out of your config and leave the first of the two out: assistants then are not offered shell lines (docs/CLOUDFLARE_ASSISTANT.md).

Polar.sh billing secrets (`POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_PRODUCTS_JSON`) are completely optional — leave them unset on a private or self-hosted deployment.

#### Outbound OAuth & Org/Team tie-ins (optional)

Every self-hosted instance automatically unlocks both Tier A (`agent-held`), Tier B (`host-brokered`, personal & shared team `page` custody), BYO custom OAuth 2.1 providers (`custom:<slug>`), and GitHub/Google org group admission:

- **Dedicated config encryption key (recommended):** Set `OAUTH_CONFIG_KEY` (32 random bytes) so BYO `client_secret`s and inbound HMAC webhook secrets are AES-256-GCM encrypted in D1 independently of `HOST_ATTESTATION_KEY`. Without `OAUTH_CONFIG_KEY` or `HOST_ATTESTATION_KEY` the host refuses to store these secrets.
- **Built-in third-party providers:** GitHub and Google automatically reuse your existing login OAuth apps and `/auth/callback/{github,google}` callback URLs out of the box (with Google incremental authorization `include_granted_scopes=true`), or you can override either with a dedicated client in `OUTBOUND_OAUTH_CLIENTS_JSON`. For other providers, register OAuth apps with redirect URI `https://app.yourdomain.com/auth/outbound/callback/<provider>` and upload them via `OUTBOUND_OAUTH_CLIENTS_JSON` (or run `node scripts/setup-oauth.ts --config server/wrangler.my-tendriller.jsonc`).
- **Instant GitHub org offboarding (optional):** Set `GITHUB_ORG_WEBHOOK_SECRET` and point org/GitHub App webhooks (`organization`, `membership`) to `https://app.yourdomain.com/api/webhooks/github-org`.

## Branding

The service's own pages, and the text the kit and Home write inside pages, can carry your name (the defaults are Tendriller's). On Cloudflare, set these in the environment of `scripts/provision.ts` and they go into the deployment's config; on your own machine, use `tendril host set NAME --value …`.

| Variable | Meaning |
|---|---|
| `BRAND_NAME` | The product name (up to 40 letters, digits, spaces, `. _ -`). |
| `BRAND_PAGE_WORD` | What people call a page, one word of 2 to 24 letters (`dub`). Unset: Tendril. |
| `BRAND_ASSET_BASE` | An `https` folder with `icon-64.png`, `icon-180.png`, `icon-192.png`, `icon-512.png`, `logo.png` and `logo.webp`. |
| `BRAND_SUPPORT_URL` | An `https:` or `mailto:` support link in the footer. |
| `BRAND_TERMS_URL`, `BRAND_PRIVACY_URL` | Your own documents; `/terms` and `/privacy` redirect to them. |

A value that does not fit is ignored, and the default applies. The service's address is `PUBLIC_BASE`. Package names, the `tendril` command, documentation, routes and protocol identifiers keep their names, and the other legal pages in `server/public/legal` are yours to replace.

## Move an existing workspace to your self-hosted instance

1. Download your account export from `/dashboard/export` on your previous host if you want an archive.
2. In your workspace, point `tendriller.json` (or initialize a fresh workspace via `tendril workspace init --service https://app.yourdomain.com ...`) to your new service origin.
3. Run `tendril page init <slug>` and `tendril page publish <slug>` for each page you want to host there.

See [Host operations](OPERATIONS.md) for deployment verification, OAuth setup, and [storage upgrades](OPERATIONS.md#storage-upgrades), which keep every page and account, and [WebRTC media](WEBRTC_MEDIA.md) for direct media rooms.
