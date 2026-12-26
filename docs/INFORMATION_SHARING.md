# Verified sharing between Tendrils

A Tendril can use what stands in another page's log without trusting that page's devices, its host or
any service to say so. The other page shows signed rows of its state, and this page's own program
checks them before it uses them (Chronolog's `docs/SHOWN.md`).

## Use it from a page

```js
// On the source page: rows of a domain, under the newest state its signers signed.
// `taker` names the topic that may use a row, once. Null while nothing signed can be shown yet.
const shown = await session.show('app',
  [{ path: ['topic', 'ballots', 'yes'], taker: ['topic', 'board'] }], { as: 'poll' });

// On the receiving page: an administrator says once whose rows count, and for which domain
await session.setSource('poll', { logId: '<poll log id>', domain: 'app' }, { for: 'app' });

// A write carries the rows; anyone who may write can bring them
await session.submit({ updates: [{ topic: 'board', command: 'take', input: null }], shown });
```

The receiving program reads them as `tx.shown`, already checked against the source's signatures:

```js
const poll = (tx.shown ?? []).find(from => from.of === 'poll');
const row = poll?.rows.find(row => row.found && row.path[2] === 'yes');
if (!row) return { ok: false, code: 'board:no_shown' };
```

`setSource(name, null, { for })` ends it. Without a `domain`, a source is another log whose people get rights
here; `await session.sources()` lists those.
To carry rows from one page to the other, encode them with `encodeLogWire` and read them with
`decodeLogWire` (`@chronolog/peer-session/log-service`).

## What it establishes, and what it does not

- The rows stood in the state that enough of the source log's signers signed. Whether that log's
  programs and members deserve belief is what the administrator decides with `setSource`.
- A row with a `taker` is used at most once there: a second write with it is refused (`shown:taken`).
- Whoever gets rows can read them: show from a private group only what may leave it.
- Rows can be older than the source page is now. A rule's `age` says how old they may be.

A page whose own code is proved is a [verified page](VERIFIED_PAGES.md).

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

Home does not show rows. A linked page follows Home's log as a source of people's rights
(`setSource('home', { logId })` and grants to `from:home/<audience>`), and a team's pages follow the
roster log the same way. Copies follow their parent through family command facts ([page forks](PAGE_FORKS.md)).

## Between domains and logs

Chronolog moves verified data between the domains of one log and between logs in one way, described in
its [cross-domain guide](https://github.com/werg/chronolog/blob/HEAD/docs/CROSS_DOMAIN.md):

- A write shows rows of another domain of the same log: `submit({ updates, refs: [{ domain, path, fields }] })`.
  The program reads them with `ctx.shownRow`.
- A topic's binding `config.exports` names rows of the topic, or of a query over its database, that can
  be shown one by one. Its other columns stay hidden.
- A program sends messages by returning `outbox`. A topic takes them from the senders its binding's
  `config.takesOutboxFrom` names. They are delivered once, by the devices or, between public logs, by the
  service; `status.outbox` says what is pending.
- A query reads other domains that its reader may see (`ctx.domain(name)`), and `sqlJoin` joins the
  databases of several domains.
- `proveBalanceRef` and `proveOutboxRef` prove in zero knowledge that a balance is large enough, or that
  a message is there.

[Verified pages](VERIFIED_PAGES.md) have their own rules.

See the [design record](design/VERIFIABLE_INFORMATION_SHARING.md) for the decisions behind this and
what remains.
