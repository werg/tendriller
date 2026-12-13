# Verified sharing between Tendrils

A Tendril can use a result computed from another page's log without trusting that page's
devices, its host or any service to compute it. The receiving device checks the result itself: it
re-folds the signed facts the result came from with the source page's own programs (replay), or it
checks a sequence proof with a pinned verifier. Anyone can check a shared result the same way in a
browser, with no account, at the service's static verifier (`/verify/`).

This is Chronolog's page-log observation protocol (`docs/PAGE_OBSERVATIONS.md` in Chronolog), served
by every page owner (the browser Worker and the agent's native page) as `observations.*` and
`outbox.*` and exposed to page code as `session.observations` and `session.outbox`
(`session/log-observations.mjs`, `@tendriller/core/log-observations`).

## The pieces

- **Export**: a named projection of one topic of the page, either the topic program's answer to a
  query (`{ topic, query }`) or the topic state at a JSON path (`{ topic, path }`). An export is
  configuration of the device that shares it; a page declares its exports so every device that
  opens it defines them.
- **Packet**: a certificate and every node needed to check it (`chronolog-page-observation-packet/v1`,
  JSON text). A replay certificate names the source log, its domain, the projection, the result and
  the exact set of signed facts it covers (the authority domain plus the observed domain, in authored
  order). The packet carries the log's genesis, those facts and the programs. A proof certificate
  carries ML-DSA authentication and projection receipts instead of facts.
- **Outbox**: a topic of a public page (`chronolog.outbox`, bound by an administrator) where the page
  writes one delivery fact per target page: `{ to, name, certificate }`. The packet's nodes are
  public content of the page log, so any reader of the page can fetch them.
- **Connection**: what a receiving page expects of a source under a local name: the source log id,
  its domain (`app`, a page's own topics, by default) and the projection, plus the source page's
  address to follow it.
- **Verdict**: per connection, on each device: `verified` (a certificate covers every fact of the
  source domain this device learned from any verified certificate), `behind` or `incomparable` (none
  does), `pending` (nothing verified yet) or `conflict` (two certificates over the same facts
  disagree, which a correct fold never produces). Evidence is kept per device and verified again when
  the session first reads it after opening. No device writes a verdict into a log for others to trust.

## Declare it

```js
// domain.mjs
export const observations = {
  exports: [{ name: 'tally', topic: 'poll', query: { query: 'tally', arguments: null } }],
  outbox: true, // a public page: its administrator installs the outbox in the page's public domain
  connections: [{ name: 'other-poll', source: '<64-hex log id>', page: 'https://<other page>/', topic: 'poll', query: { query: 'tally', arguments: null } }],
};
// worker.mjs
servePageWorker({ definition, imports, topics, observations });
// agent.mjs
export const openPage = context => openNativePage(context, { definition, imports, topics, observations });
```

A declarative page without its own `agent.mjs` takes `observations` from `domain.mjs` or `tendril.json`
`"observations"` in the agent program; its generated browser Worker does not, so its page code calls
`session.observations.connect(...)` itself when its devices should show a result.

## Use it from a page

```js
import { mountObservation, downloadObservation, verifierUrl } from '@tendriller/kit/helpers/verified-observations';

// Share: a packet anyone can verify, and a delivery to another page through this page's outbox
const shared = await session.observations.share('tally');        // { certificate, source, result, packet }
await session.outbox.send('tally', '<target page log id>');      // administrators and writers
await downloadObservation(session, 'tally');                     // saves tally.observation.json

// Receive: follow a public page and show its result with this device's verdict
await session.observations.connect({ name: 'poll', source: '<poll log id>', page: 'https://<poll page>/', topic: 'poll', query: { query: 'tally', arguments: null } });
mountObservation(element, session, 'poll', { render: tally => `${tally.counts.Yes} yes` });
const state = await session.observations.get('poll');           // { status, result, evidence, coverage, rejected }

// A packet from anywhere (a download, a message): check it, or keep it as evidence
await session.observations.verify(packetText);
await session.observations.receive(packetText);
```

The [verified-poll template](tutorial/templates/verified-poll/domain.mjs) puts this together: one ballot per
voter on a public page log, the tally as an export, delivery to other pages, following other polls,
and a link to the static verifier.

## Following is peer to peer over page logs

A receiving page's owner follows each connection that names a source page: it reads the source's
public log at `<page>/_tendril/log/*` as a signed-out visitor does (a throwaway device key,
credentials omitted), takes the outbox deliveries addressed to its own log id, fetches each packet's
nodes from the source log's content, and verifies them on this device. It polls every minute while
the page is open, and on `observations.follow(name)` ("Check again"). The source's log service is an
untrusted store: it can withhold or delay a delivery, never change a result. The receiving page's
own service sees nothing of it.

A private page has no public domain, so it has no outbox and cannot be followed. It shares packets
directly: `observations.share(name)` on a device that holds the domain, carried by any channel
(a download, an MCP result, a message), and `observations.receive(packet)` on the other side.

## The static verifier

`<service>/verify/` is a static page (`verifier/`, built into `server/public/verify/`). A visitor pastes
or opens a packet; the browser re-folds a replay certificate's facts in a QuickJS sandbox, or checks a
proof with the pinned sequence verifier WASM served beside the page (its hash is checked against
`SEQUENCE_VERIFIER_CAS_REF` before use), and shows the source log, the coverage and the result. Its
Content-Security-Policy lets it fetch only its own files: nothing pasted leaves the browser, and the
service verifies nothing on anyone's behalf. Programs use `verifyPageObservation` from
`@chronolog/peer-session/proofs` for the same check.

## Agents

The MCP tools `page_observations`, `page_observation_export`, `page_observation_share` (with `to`, a
delivery through the outbox), `page_observation_verify` (`keep: true` keeps it as evidence) and
`page_observation_connect` call the same owner extensions on the agent's own device.

## What a verified result establishes, and what it does not

- It establishes that the source log's genesis, these exact signed facts and the source's pinned
  programs produce this result: every fact is signed by a key the log's authority admits at its
  author time, and the fold is recomputed here.
- It does not establish that the source has no later facts. Coverage is exact; a newer certificate
  that covers more supersedes an older one on each device that has seen both.
- It does not establish that the source consented to a recipient: exports are local configuration,
  not an on-log disclosure policy.
- Replay discloses the facts it covers. A packet of a private domain carries that domain's inner
  facts in the clear to whoever holds it, so the outbox refuses to publish one.
- Authority positions are author times. The live page fold on the current pin orders authority by
  receipt time, so in rare edge cases (a grant and a use written in the same instant from two
  devices) a certificate and the live view can differ until Chronolog's authored-order authority
  lands everywhere.
- Derivations, foreign imports and private content reads are not supported in a replayed domain.

## Proofs

Sequence proofs (`risc0-sequence/v1`) verify through the pinned verifier, in Node and in the browser.
Chronolog's current guests prove statements about its earlier operation format, not page facts, so a
page cannot prove its own results yet: replay is the evidence pages use. A proof certificate whose
source the existing guests cover verifies on any page that holds the verifier and at `/verify/`.
Proving stays an explicit, owner-run native job (`tools/prove-sequence.mjs` in Chronolog); a session
never proves on its own, and an owner attaches receipts it proved (`app.observations.attachProof`).
A secret ballot or a private tally needs a page-fact guest pair, a re-pinned verifier and fresh
receipts; see Chronolog's `docs/PAGE_OBSERVATIONS.md` for that requirement.

## Home links

A Personal Home opens the owner's pages on a new device with no other device online. It does so
with keyrings: members admitted under `keyring:<scope>` whose keys derive from a 32-byte secret
(`contract/keyring.mjs`), sealed every key of the page like any member and holding the page's
owner-only declared groups.

- **Linking a page, automatically** (`keyring:home`): Home keeps an inbox key in its `access`
  group (an ML-KEM-768 key pair; `homeInbox.ensure` publishes its public half to the account at
  first setup, `_tendril/account/home-inbox`). The host names it to a private page's owner and
  agents (`homeInbox` in `_tendril/log/page`). Whoever administers the page and holds its keys (the
  agent that created it, or the owner's browser) makes the page's keyring secret, seals it to the
  inbox key for the host to keep (`_tendril/log/home-seal`, public ciphertext), and admits the
  keyring it derives (`session/log-home-keyring.mjs`). Home need not be open, and nobody clicks.
- **Linking a page by hand**: when Home has no inbox key yet, an administrator's tab of a private
  page offers **Connect to Home** and opens Home in a pop-up. The host confirms the page is the account's, at that origin,
  with that log. Home makes a secret for the page log, keeps it with the page's origin in its
  encrypted `access` group (the owner accounts and the recovery code; `agents: false`), and posts it
  to that exact origin after the page confirms the request; the page's Worker enrolls the keyring.
- **Opening a linked page**: a device of the account that joined the page but holds no key yet
  chooses **Open via Home**. Home posts the page's secret only to the origin it linked for that page
  log, and the device opens the keys sealed to the keyring (`admission.keyring.unlock`). For a
  page linked automatically, Home first confirms with the host that the page is the account's at
  that origin and log, fetches its seal, opens it with the inbox key, checks the keyring it derives,
  and keeps the secret in its `access` group. On a new device Home opens itself first (the
  account's copy at once, else a passkey or the recovery code).
- **Recovering Home** (`keyring:recovery`): see [Passkey unlock](PASSKEY_UNLOCK.md#home-authorization-and-encrypted-key-access).

Consequences: the secret opens only its page; anyone holding Home's access keys (the owner's
devices, the recovery code, and the host if recovery is kept with the account) can open every
linked page. Agents never hold Home's access group: they link the pages they create through the
inbox key, and `tendril home link` sends them to the browser otherwise. The host could hand a
creator a key of its own instead of Home's inbox key; in the default mode the host already vouches
for the account's devices, so this adds no trust in it. Removing the page's `keyring:home` member rotates its keys and ends the link; removing
Home's bookmark does not. Paranoid pages have no keyrings, so Home cannot open their keys; they still follow Home's list of people for roles.

Home does not use observations: it publishes its list of people as a Chronolog delegation that
linked pages follow. Copies follow their parent through family command facts ([page forks](PAGE_FORKS.md)).

See the [design record](design/VERIFIABLE_INFORMATION_SHARING.md) for the decisions behind this and
what remains.
