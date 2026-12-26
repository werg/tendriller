# Verified sharing between Tendrils

> **Retired page-session facade:** The earlier `session.observations` / `session.outbox` wrapper (`@tendriller/core/log-observations`, `page_observation_*`, and the `verified-poll` starter) has been removed because the page-log layer never verified or settled outbox certificates cryptographically. Verifiable cross-page and cross-domain sharing now builds directly on Chronolog's unified `state-tree` + `shown` + declarative `exports` (`record64` / `balance16`) + fold-verified `outbox` (`takesOutboxFrom`, 64-byte `head` digest binding, automatic `outboxCourier`) + read-only `ctx.domain()` / `app.sqlJoin()` + Plonky3 BLAKE3 STARK `zk-shown` (`proveBalanceRef` / `proveOutboxRef`) primitives ([chronolog/docs/CROSS_DOMAIN.md](https://github.com/werg/chronolog/blob/HEAD/docs/CROSS_DOMAIN.md), [docs/VERIFIED_PAGES.md](VERIFIED_PAGES.md)).

A Tendril can use a result computed from another page's log without trusting that page's
devices, its host or any service to compute it. The receiving device checks the result itself: it
re-folds the signed facts the result came from with the source page's own programs (replay), or it
checks a zero-knowledge proof over those signed facts with a pinned verifier, without seeing them
(proof). Every shared result carries the source log's signed consent to share it with the receiver.
Anyone can check a shared result the same way in a browser, with no account, at the service's static
verifier (`/verify/`).

## The pieces

- **Export**: a named projection of one topic of the page, either the topic program's answer to a
  query (`{ topic, query }`), the topic state at a JSON path (`{ topic, path }`), or a page program
  over the signed facts of the topic's domain (`{ topic, projection: { kind: 'page-sequence', program } }`),
  which is shared only with a proof. An export is configuration of the device that shares it; a page
  declares its exports so every device that opens it defines them.
- **Consent**: the source page's signed declaration, on its log, that an export may go to some pages
  (`to`: page log ids, or `*` for anyone). Only an administrator writes it (the outbox program's
  `consent` command); every certificate links a replay of it, and receivers refuse a result whose
  consent does not cover them, names another export, or was withdrawn.
- **Packet**: a certificate and every node needed to check it (`chronolog-page-observation-packet/v1`,
  JSON text). A replay certificate names the source log, its domain, the projection, the result and
  the exact set of signed facts it covers (the authority domain plus the observed domain, in authored
  order). The packet carries the log's genesis, those facts and the programs. A proof certificate
  carries the page-fact authentication and projection receipts, the program and the covered fact
  ids' commitment instead of facts, and the consent's replay certificate (its consent facts only).
- **Outbox**: a topic of a public page (`chronolog.outbox`, bound by an administrator) where the page
  writes one delivery fact per target page (`{ to, name, certificate }`, refused unless the export's
  consent covers `to`) and its consents. The packet's nodes are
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
  // `to`: the log's signed consent, written by the first administrator device that opens the page
  exports: [{ name: 'tally', topic: 'poll', query: { query: 'tally', arguments: null }, to: '*' }],
  outbox: true, // a public page: its administrator installs the outbox in the page's public domain
  connections: [{ name: 'other-poll', source: '<64-hex log id>', page: 'https://<other page>/', topic: 'poll', query: { query: 'tally', arguments: null } }],
};
// worker.mjs
servePageWorker({ definition, imports, topics, observations });
// agent.mjs
export const openPage = context => openNativePage(context, { definition, imports, topics, observations });
```

A declarative page without its own `worker.mjs` or `agent.mjs` takes `observations` from `domain.mjs`
(or `tendril.json` `"observations"` in the agent program): its generated browser Worker passes
`domain.observations` to `servePageWorker`.

## Use it from a page

```js
import { mountObservation, downloadObservation, verifierUrl } from '@tendriller/kit/helpers/verified-observations';

// Share: a packet anyone can verify, and a delivery to another page through this page's outbox
const shared = await session.observations.share('tally');        // { certificate, source, result, packet }
await session.observations.consent('tally', ['<target page log id>']); // administrators; or `to` in the declaration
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

The [verified-poll template](tutorial/templates/verified-poll/domain.mjs) puts this together with
attestations and proofs: a public question, ballots in a key group only the poll's writers hold, the
tally as a proved export consented to anyone, attested by two members at once and proved when the
owner's agent has a proof, delivered through the page's outbox to the page itself so every visitor's
device verifies it without seeing a ballot, following other polls, and a link to the static verifier.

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
(a download, an MCP result, a message), and `observations.receive(packet)` on the other side. A
public page with private key-group domains shares their proved exports through its outbox: the
proof certificate discloses no fact.

## The static verifier

`<service>/verify/` is a static page (`verifier/`, built into `server/public/verify/`). A visitor pastes
or opens a packet; the browser re-folds a replay certificate's facts in a QuickJS sandbox, or checks a
proof with the pinned sequence verifier WASM served beside the page (its hash is checked against
`SEQUENCE_VERIFIER_CAS_REF` before use), and shows the source log, the coverage, the consent and the
result. Its
Content-Security-Policy lets it fetch only its own files: nothing pasted leaves the browser, and the
service verifies nothing on anyone's behalf. Programs use `verifyPageObservation` from
`@chronolog/peer-session/proofs` for the same check.

## Agents

The MCP tools `page_observations`, `page_observation_export` (`program` for a proved export),
`page_observation_consent`, `page_observation_prove`, `page_observation_share` (with `to`, a delivery
through the outbox), `page_observation_verify` (`keep: true` keeps it as evidence) and
`page_observation_connect` call the same owner extensions on the agent's own device.

## What a verified result establishes, and what it does not

- It establishes that the source log's genesis, these exact signed facts and the source's pinned
  programs produce this result: every fact is signed by a key the log's authority admits at its
  author time, and the fold is recomputed here.
- It does not establish that the source has no later facts. Coverage is exact; a newer certificate
  that covers more supersedes an older one on each device that has seen both.
- It establishes that the source log's administrator consented, on the log, to share this export
  with the receiver. A packet carried by another channel still reaches whoever holds it; consent
  says whom the source meant, and receivers outside it refuse the result.
- Replay discloses the facts it covers. A packet of a private domain carries that domain's inner
  facts in the clear to whoever holds it, so the outbox refuses to publish one; prove the export
  instead.
- Authority positions are author times. The live page fold on the current pin orders authority by
  receipt time, so in rare edge cases (a grant and a use written in the same instant from two
  devices) a certificate and the live view can differ until Chronolog's authored-order authority
  lands everywhere.
- Derivations, foreign imports and private content reads are not supported in a replayed domain.

## Attested by members

A page program over a key-group domain is also shared at once, before any proof exists, attested by
members (Chronolog's Tier A, `docs/VERIFIABLE_SHARING.md`). The log declares how many members must
attest it: `observations.consent(name, to, { quorum })`, or `quorum` in the declaration. Each member's
device evaluates the program over the facts it holds and signs the result
(`observations.attest(name)`, read access); members holding the same facts sign the same statement.
`share(name, { evidence: 'attested' })` gives a certificate that carries those signatures, and a
receiver checks them with the pinned attestation-quorum verifier against who may read the domain on
the source log: it trusts that a quorum of members signed, and sees no fact.

A declared export with a `quorum` or `deliver` (`'self'` or page log ids) is handled on each device
after a change of its topic, at most once per 1.5 s window: a member device attests and, once the
quorum holds, delivers the attested result through the outbox; a delivery of the same statement is
not repeated. The result of a public domain is delivered as a replay instead (anyone checks the
signed facts), unless the export is declared `evidence: 'proof'`, whose replay is refused by name.
Nothing waits for finality or for the proof, which is delivered when the owner's agent has it.

## Proofs

A proved export is a page program (Chronolog's `PageSequenceProgram`: the `signed-updates` or
`records` profile, an optional author set, a filter, a `distinct` key and an output such as `count`,
`sum`, `tally` or `snapshot`) over the signed facts of one domain in authored order. Chronolog's
page-fact guests prove two statements: these facts carry valid ML-DSA signatures of their authors for
this log and label (authentication), and the program gives this output over exactly them
(projection). Receivers check both receipts with the pinned verifier: Workers fetch it from their
page host (`/_tendril/sequence-verifier.wasm`), agents read it from the pinned package, and the
session refuses bytes other than the pinned ones.

Proving is an explicit, owner-run native job (RISC Zero, several GiB of memory); a session never
proves on its own. Its cost is linear in the covered facts, about 2.8M guest cycles of signature
verification each: a handful of ballots takes a few CPU hours with lift and join on a 4-thread
prover, and tallies beyond a few dozen ballots need a GPU prover. The owner's agent runs `page_observation_prove`: it reads the export's facts
on its own device (`observations.witnesses`), runs Chronolog's `tools/prove-page-observation.mjs`
(`prover`, or `CHRONOLOG_PAGE_PROVER`, in a Chronolog checkout with built proof artifacts), deletes
the facts and traces, verifies the receipts and attaches them (`observations.attachProof`). After
that, `share` and `send` give the proof certificate.

What a proof does not establish: that the source's topic programs accepted each covered fact (the
program sees signed facts, not the fold's verdicts), or that each author held a role at its author
time; restrict `authors` or design the program so a signature is enough. Members of a key group can
read each other's facts; a proof hides them from everyone else.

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
- **Who signs Home's list**: the log of a Home names its owner's keys (`signers.list` in its genesis),
  starting with the device that makes it; one of them is enough for a page that follows the list. A
  team's roster log names the host's keyring there. An agent makes no Home (`HOME_BY_AGENT`), and the
  host opens no log whose list names anybody else.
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
Home's bookmark does not. Paranoid pages have no keyring for Home, so Home cannot open their keys; they still follow Home's list of people for roles.

Home does not use observations: it publishes its list of people as a Chronolog delegation that
linked pages follow. Copies follow their parent through family command facts ([page forks](PAGE_FORKS.md)).

See the [design record](design/VERIFIABLE_INFORMATION_SHARING.md) for the decisions behind this and
what remains.
