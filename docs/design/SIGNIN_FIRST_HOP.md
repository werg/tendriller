# Removing the first sign-in hop (proposal, for review)

Status: proposal only, nothing implemented. Owner decision needed on option A.

## Where a first visit spends its time before any HTML

A device without a page cookie opening a page link (`https://<page-host>/s/<key>/`) today:

| Hop | Request | Server time | Wall time on staging (FRA, desktop) |
|---|---|---|---|
| 1 | page origin: base without cookie → `302` to the service's `/auth/page?tendril=…&key=…` | 46 ms (page object check) | ~616 ms incl. TLS to the page host |
| 2 | service `/auth/page` (service session) → `303` to the page's `_tendril/auth/session?code=…` | ~114 ms (now one parallel round) | ~301 ms incl. TLS to the service |
| 3 | page `_tendril/auth/session` → the page document itself (since 5e20d0cb; it was a `303` plus hop 4) | ~85 ms + document | ~280 ms |

Hops 2 and 3 are needed: the service session lives on the service origin and the page session on the page origin, and the two are deliberately different sites. Hop 1 exists only because the link points at the page, and the page cannot know that this browser has no page session until the request arrives.

## Options

**A. Share links that start at the service (recommended).** A link handed to someone who has not opened the page yet (invites, "share this page", the URL an agent gives a person at delivery) points at the service's existing `/auth/page?tendril=<id>&key=<key>` instead of the page base. A fresh device goes service → page document: hop 1 disappears (one round trip plus one TLS handshake, ~250–600 ms on staging, more on phones). No server change: the endpoint already exists, already validates the key against the page object, and already redirects only to that page's own origin.
- A device that already has a page session pays one service round trip it would not have paid with the page URL: it gets a fresh code and lands on the page. So the page URL stays the address for bookmarks, the installed app and the owner's own links; only "first open" links change.
- The visible link shows the service domain instead of the page host, which matters for custom domains. Keep page-host links for custom domains (or add `&host=`, which `/auth/page` already accepts and verifies).
- Security: no new endpoint, no new redirect target. The existing checks stay (key validated by the page object, target derived from the page id or a verified host, single-use 2-minute code). The link carries the same secret (the key) as today's page URL.
- Work: `tendril page share` / delivery output and agent docs (AGENT_DELIVERY.md) print the first-open link; invites already go through the service (`/invite/…`).

**B. A cheaper hop 1.** Keep page links, but answer a cookie-less request to a page that needs sign-in without the page-object check, from a per-isolate cache of "this page has no public readers" (`open_readers`, display links). Saves only ~46 ms server time; the round trip and TLS stay. Low value.

**C. Browser identity APIs (FedCM, Storage Access).** Could let the page origin learn the service session without navigating away. Chromium-only today, needs prompts in some cases, and changes the trust model. Not now.

## Recommendation

Do A for first-open links and leave page URLs as they are everywhere else. Measure with the staging first-visit bench (`first-visit2.mjs`) using the service-first link: expected first data −250 to −600 ms on a fresh device. B only if hop 1 still shows up after A.
