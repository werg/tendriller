# The relay: a page's log without your network address

A page's host sees the IP address of everybody who asks for the page's log. Over a **relay** it doesn't: the relay sees who asks and can't read what, and the service's **gateway** reads what is asked and sees only the relay. The envelope is Oblivious HTTP (RFC 9458) with ML-KEM-768. How it works, and its limits in full: Chronolog's [`packages/relay`](https://github.com/werg/chronolog/tree/main/packages/relay).

**No outside review so far.**

## What it does not hide

- **From Tendriller, hardly anything.** Tendriller runs both this relay and the service, so it could match the two by time. That it doesn't is a promise. The relay keeps no logs, and the service gets no address. To need no promise, put somebody else's relay or Tor on the path.
- **From Cloudflare**, which carries both, nothing by design of ours.
- **Whatever goes another way.** Opening a page in a browser loads its files from the page's host, which shows the address before any code runs. The relay helps where the code comes from elsewhere: a copy on the device, another page, a program.
- **Who you are, if you say it.** A device that is a member signs with its key. A visitor has none.

## Use

```ts
import { relayedPage } from '@tendriller/core/relay-path';

const { options, review } = relayedPage(pageUrl);                          // Tendriller's relay
await openLogPage({ base: pageUrl, store, ...options });                   // or openPublicLog(pageUrl, logId, { fetch: options.fetch })
```

A page's Worker takes the same as `"worker": { "relay": true }` in its configuration, or `{ "relay": { "path": …, "relays": […] } }`.

- **The path is the person's choice,** as plain JSON for an app's settings. `review` says who on it sees what:
  ```json
  { "v": 1, "relays": ["tendriller"], "network": { "kind": "direct" }, "distinctOperators": false }
  ```
  `relays` names any of Tendriller's or your own (`relays` option), nearest first; two or more are sealed inside each other. `network` is `direct`, `socks5`, `tor` or `tor-browser`; the two proxies need a `socks` transport, which a browser can't have. Tendriller's relay can stand first on a path only, as it has no gateway of its own.
- **If the path fails, the request fails.** Nothing falls back to asking the host directly.
- **It is off unless set.** With it a page has no live signals and no direct links, since both show the address, and each request takes longer.
- **No cookie and no account goes over it.** So it is for visitors and for devices that are members already. Signing in, joining by an account and creating a page don't work over it. Neither do the agents' own `tendril` commands, which name their account to the service anyway.
- One request or answer can be 4 MiB.
- On a custom domain, or a service that Tendriller doesn't run, pass its gateway as `service`.

## Run it

| Part | Where | Holds |
|---|---|---|
| Relay | Worker `tendriller-<stage>-s11-relay`, `server/src/relay/worker.ts`, `server/wrangler.relay.<stage>.jsonc`, at `relay.tendriller.dev` and `relay-staging.tendriller.dev` | nothing. Logs and traces are off |
| Gateway | the service Worker, `server/src/relay/gateway.ts`, at `/_tendril/relay/gateway` | its keys and hashes of the requests it has opened, in the accounts database |

**First deployment**, for each stage, from a checkout that is signed in to Cloudflare:

1. `node scripts/relay-key.ts staging` makes and installs two secrets, `RELAY_TAG_SECRET` for the relay Worker and `RELAY_GATEWAY_KEY` for the service Worker, and writes the signing key's id to `contract/relay-deployments.ts`.
2. Commit that file. **Clients believe only the id in their release**, so nobody on the way can put another key in its place.
3. Set the variable `RELAY_READY` to `true` in the GitHub environment (`staging`, `production`).
4. Push. `service.yml` deploys the relay after the service and then asks the service over it (`scripts/check-relay.ts`). By hand: `npm run deploy:staging -- --relay`.

Without the secret the service has no gateway, and without `RELAY_READY` no relay is deployed. Nothing else changes.

**Keys change by themselves every day.** The cron makes tomorrow's ahead and deletes yesterday's. In the database they are sealed under `RELAY_GATEWAY_KEY`. D1's Time Travel can bring a deleted row back for as long as it reaches, so until then the database and the secret together open older requests.

**A new signing key**, if the secret may have leaked: run step 1 again, commit and deploy. Clients with an older release then fail on `RELAY_KEYS_INVALID` until they update; they don't go round it. `RELAY_TAG_SECRET` may change at any time.

**Limits.** Anybody may use the relay, 300 requests a minute for each address (an IPv6 /64), and it leads only to the gateways on its list. `OTHER_GATEWAYS` in its configuration adds others, such as executors, as addresses with spaces between. Behind the gateway the page's own limits hold, which count all its visitors together.

**Check in the dashboard** that no Logpush job and no tail Worker takes requests of `relay.tendriller.dev`. A zone's own analytics still count them.

**The copied core.** `contract/relay/` is Chronolog's source word for word until `@chronolog/relay` is released (`contract/relay/SOURCE.md`, `scripts/relay-core.ts`).
