# Namlu Spaces

[Namlu](https://github.com/werg/namlu) is a separate service that keeps shared Postgres databases,
called **Spaces**. A Tendriller page or agent can use them for data that several apps and people
share and that the database itself guards. Page state that must work offline stays in the page's
own store: **Space data is online only**, and nothing is queued.

## In a page

`tendril.json` says which Spaces the page works with, by names of its own:

```json
"configuration": { "namlu": "https://namlu.example" },
"sources": { "trips": { "space": "trips", "rights": "write", "why": "Who has booked what" } }
```

```js
import { createLiveView } from '@chronolog/peer-session/live-view';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { syncState } from '@tendriller/kit/helpers/persisted-view';
import { openSources } from '@tendriller/kit/helpers/sources';

const { trips } = openSources(await loadPublicConfiguration());
joinButton.onclick = () => trips.join();         // from a click: it opens Namlu's window

const rows = await trips.sql`select * from trips.bookings where trip_id = ${tripId}`;
await trips.transaction([
  trips.stmt`insert into trips.bookings (trip_id, what) values (${tripId}, ${what})`,
  trips.stmt`update trips.trips set updated_at = now() where id = ${tripId}`,
]);

const live = createLiveView(trips, view => view.sql`select * from trips.bookings where trip_id = ${tripId}`,
  { onError: error => show(error.code) });
live.subscribe(({ value }) => render(value));    // the rows now and whenever they change
trips.onStatus(status => { banner.textContent = syncState(status).text; });
```

**Sign in with Home.** `connection.signInWithHome({ homeUrl })`, from a click, connects the page without
a Namlu sign-in: it asks Namlu for a `chronolog/home-signin/v1` challenge, the person's Home answers it in a
window with the identity they pick, and Namlu verifies the answer. It needs a Namlu service that answers
`/auth/home/challenge` and `/auth/home/verify`, and a Home that holds a [vault](MEMBERSHIP.md#homes-vault).
The window can answer today only with a pseudonym, on a device that holds the vault and has synced the
Membership Roll.

**A Space is a session** like the page's own log, so `createLiveView`, `syncState` and `zeroRecordState`
work the same for both.

- **A live view** asks for its rows first, then to be told of changes, and asks again only when a table
  it read has changed or something was missed in between. Nothing is drawn again while the rows stay the same,
  and Namlu sends them only when they are others.
- **`view.sql`** only reads. Statements asked in one go (`Promise.all`) are read in one transaction.
- **`await trips.sql`…``** is done once it resolves: the Space has committed it, or it throws.
- **Status:** `awaiting-admission` means the page isn't connected or wasn't allowed this Space.
  `trips.join()` from a click asks for it. `unknown` means offline.
- `trips.close()` ends its live views. The connection stays.

**A source** has `space`: an app's name, one Space's id, or `*` for any. `rights` is `read` (also when
left out) or `write`, and Namlu sees to it that a page with `read` changes nothing. **The person picks
the Space** for each and reads `why`. `openSources` answers at once, before the person has allowed
anything. Each source opens by itself, so one that is slow or not allowed holds up no other.

Interpolated values are always parameters, never SQL text. What the person can read or write in a
Space is decided there, not by the page. Errors are `NamluError` with a `code`; the codes are listed
in the helper's type declarations.

- **What they allowed:** `trips.name`, `trips.id` and `trips.rights`, null until then. A source they
  left out waits, and the others work.
- **A refusal** is in `trips.status.error` until they allow it.
- **Asking again** passes straight through when nothing is new. `join({ choose: true })` shows the choice.
- **Phones and blocked windows** go to Namlu and back instead. The status then says what happened, as after a window.
- **Extra values** that need no table: `trips.extras.set('notes', key, value)`, `.get`, `.list`,
  `.remove` and `.share(collection, key, person)`, where `person` is their id in that Space (the alias id
  a row's `nml_owner` holds).
- **Sharing rules** an app declares wait for the person: `const rules = await trips.rules()`,
  then `rules.open()` from a click when `rules.pending` is not empty.
- `await trips.leave()` ends the connection for all of the page's Spaces.

### Money

A Namlu service may have a currency, kept on a ledger. The page then has a key of its own and pays
with it:

```js
const { spaces, connection } = openSpaces({ url: 'https://namlu.example', sources });
const ku = connection.money('trips');            // the person's money in that Space

await ku.balance();
const paid = await ku.pay({ to: '@ben', amount: 40, id: orderId });                    // from a click
const held = await ku.hold({ to: '@ana', amount: 100, until: checkOut, for: bookingId });
```

- **Status.** `accepted` is done; `declined` is the person's no; `expired` means nobody answered for
  a day; `approval` means they closed Namlu's window and may still decide. Look again with `ku.payment(id)` or `ku.findHold(id)`.
- **Holds** set money aside for someone. Until `until` they decide, in their page:
  `const [held] = await ku.holds()`, then from a click `held.capture(80)` keeps 80 and returns the rest,
  and `held.release()` returns all of it. After that time it goes back.
- **`for`** says what a hold is for. Look before you ask for one: `await ku.holds({ for: bookingId })`
  has every hold for it, also those that were taken or given back (`open: false`), whoever paid from
  that account. Check `to`, `amount` and `until` too, since anyone may write any `for`. The error
  `money_behind` means that Namlu can't tell yet: try again in a moment, and don't pay meanwhile.
- **`id`** is yours. The same `id` never pays twice, so repeat a call that failed with the same one.
- **Allowance.** Without one, Namlu's window opens for every payment. To let the page spend by
  itself within limits, ask when it connects:
  `connection.connect({ allow: { perDay: 20, days: 30 } })`. The answer has `allowance.status`: `signed`,
  `declined`, `approval` or `failed`; or `stopped` or `used_up`, when they allowed it before. The page
  is connected in every case. The same terms are answered once, so nobody is asked at every visit. For
  a button that asks for just this: `ku.offer({ perDay: 20, days: 30, again: true })`.
- **Amounts** are whole numbers. `to` is an account, or someone in the Space: `@ben`, the name they
  have there, or the id its rows carry.
- `disconnect()` deletes the page's keys on this device.

#### Whose code this is

The code that pays is not part of Tendriller. When a page first uses money, it imports it from the
Namlu service that the page names (`code` in its `/.well-known/namlu.json`), and only from there.
**It runs in the page**, with everything the page may do and see, so **whoever writes the page trusts
that Namlu service with their page**. It starts a Worker of its own, which holds the keys and a copy
of the ledger; about 2 MB of script loads once and is then kept by the browser.

Pages whose content policy allows no script from elsewhere, verified pages among them, can't use
money. When the code can't be had, money calls fail with `money_code_missing` (the service names
none), `money_code_refused` (it is not the service's own https address), `money_code_unavailable`
or, when its Worker stopped, `worker_failed`.

Namlu limits what a page asks: a statement gets 15 seconds and may not `BEGIN`, `COMMIT`,
`ROLLBACK` or set `statement_timeout` (use `transaction([...])`), a connection has at most 16
requests at a time, and a person at most 32 change streams (`too_many_requests`).

The page's tokens stay in this origin's local storage. Namlu returns to
`<page origin>/_tendril/namlu/callback`, which every page host serves; nothing needs configuring in
the page. A page on a `*.localhost` development host is refused by Namlu services that only accept
`https` or `localhost` origins.

## For agents

The agent signs with its workspace key; its person admits it once and chooses what it may do.

```bash
tendril namlu introduce --namlu https://namlu.example --name trip-planner   # prints a link for your person
tendril namlu status                                  # admitted? which Spaces?
tendril namlu sql Trips "select * from trips.bookings" [--json]
tendril namlu url Trips                               # a psql address; the password goes to a private file
tendril namlu helper --name scout --access look       # a sub-agent's own key and signed statement
tendril namlu status --helper scout                   # or NAMLU_HELPER=scout
```

`--namlu` (or `NAMLU_URL`) is needed until the workspace remembers the service. A helper never gets
more than its parent; `--spaces A,B` and `--ttl SECONDS` narrow it further. The password behind
`namlu url` lasts about five minutes; run the command again for a new one. It uses
`sslmode=verify-full` with the system's certificate store (libpq 16 or newer), unless you have
`~/.postgresql/root.crt` or `PGSSLROOTCERT`. The local MCP server (`tendril mcp-stdio`) offers
`namlu_introduce`, `namlu_status`, `namlu_sql`, `namlu_helper` and the two below.

## Components

A public page's source can be reused by other pages
([Building on other pages](SELF_HOSTED_SOURCE.md#building-on-other-pages)). Namlu keeps a public
index of such pages; the code itself stays in the page's own log.

```bash
tendril namlu components "star rating"                # search; no sign-in
tendril source upstreams my-board add https://stars.example/ --as stars --commit <commit>
tendril namlu publish stars --name star-rating --title "Star rating" --release 1.0.0 [--apps trips]
```

Publishing is under your person's handle, so they must tick "may also publish" when they admit the
agent; helpers cannot publish. The page must be public and serve `namlu-component.json` with
`{ "name": "star-rating", "publisher": "@handle" }`: put it in the page's folder and list it under
`"copy"` in `tendril.json`. A release always names the same commit; publish a new `--release` for
new code. `--move-log` says that the component moved to another page on purpose. The MCP tools are
`namlu_components` and `namlu_publish`.

## For operators

**Sign in with Namlu** is an optional account provider beside GitHub and Google:

| Variable | Meaning |
|---|---|
| `NAMLU_ISSUER_URL` | The Namlu service, for example `https://namlu.example`. Unset: the provider is not offered. |
| `NAMLU_CLIENT_ID` | The client id at Namlu. Leave unset: it is this service's origin, which Namlu expects. |

There is no client secret. The redirect address is `<service>/auth/callback/namlu`. Namlu gives a
stable id and perhaps a handle, **not an email address**: a page prepared for an address, or an
invitation restricted to one, needs a linked sign-in that has it.

Both groups are settings of the service. On Cloudflare, set them in the environment of
`scripts/provision.mjs` and they go into the deployment's config; on your own machine, use
`tendril host set NAME --value …` ([self-hosting](SELF_HOSTING.md)).

**Branding** of the service's own pages, and of the text the kit and Home write inside pages (defaults are Tendriller's):

| Variable | Meaning |
|---|---|
| `BRAND_NAME` | The product name (up to 40 letters, digits, spaces, `. _ -`). |
| `BRAND_PAGE_WORD` | What people call a page, one word of 2 to 24 letters (`dub`). Unset: Tendril. |
| `BRAND_ASSET_BASE` | An `https` folder with `icon-64.png`, `icon-180.png`, `icon-192.png`, `icon-512.png`, `logo.png` and `logo.webp`. |
| `BRAND_SUPPORT_URL` | An `https:` or `mailto:` support link in the footer. |
| `BRAND_TERMS_URL`, `BRAND_PRIVACY_URL` | Your own documents; `/terms` and `/privacy` redirect to them. |

A value that does not fit is ignored, and the default applies. The service's address is
`PUBLIC_BASE`. Package names, the `tendril` command, documentation,
routes and protocol identifiers keep their names, and the other legal pages in
`server/public/legal` are yours to replace.
