# @namlu/money

Ku, or any unit on a [chronolog-ledger](https://github.com/werg/chronolog-ledger), as a few calls: `balance`, `pay`, `hold`, `capture`, `allow`. The design is [design M](https://github.com/werg/namlu/blob/main/docs/design-M-ku-on-chronolog-ledger.md), and what Namlu answers is in the [pages protocol](https://github.com/werg/namlu/blob/main/docs/pages-protocol.md#money-on-a-ledger).

```js
const payment = await ku.pay({ to: '@ben', amount: 40, id: 'order-7' });
if (payment.status === 'approval') openWindow(payment.approveUrl);   // more than this key may spend by itself
if ((await payment.settled()).status === 'final') shipIt();
```

Send the same `id` again after any failure: it is paid at most once.

## In a page

The page's Worker holds the key and a copy of the ledger that it checks itself. Tabs only ask it.

```js
// In the Worker: methods for its session's owner extensions
import { moneyWorker } from '@namlu/money/worker';
const { methods, access, close } = moneyWorker({ sandbox, builtins });

// In a tab
import { pageMoney, forgetMoney } from '@namlu/money';
const ku = pageMoney({
  call: (name, args) => session.extensions.call(name, args),
  // `connection` is in Namlu's token answer, `money[0]` in its /.well-known/namlu.json
  whose: async () => ({ namlu, connection, space, money: discovery.money[0] }),
  token: rejected => accessToken(rejected),
});
```

- `ku.offer({ perDay: 20, days: 30 })` asks the person to let the page spend by itself. A day ends at midnight UTC, so around then the amounts of two days can be spent; `total` limits all of it. It answers with the address of Namlu's window. The same terms are answered once: `signed`, `declined`, `stopped` (they ended it since) or `used_up` (its total is spent), until the time is over. For a click on the button that asks for exactly this, add `again: true`, and they are asked anew. A question nobody answered for a day is asked anew by itself.
- Until the person signs for the first time they have no account: `info().account` is `null`, the balance is 0, and every payment goes to Namlu's window. The first signature makes the account.
- Each Space has a key and an account of its own, so nobody can tell that they are one person's.
- `forgetMoney(call, connection)` after disconnecting deletes the keys. What they could still spend, nobody can any more.
- `not_a_writer`: until Chronolog 0.4.0 the ledger's owner must admit each key that pays without the window. After that, the payer's signature is enough, and this answer goes.

- `MONEY_ACCESS` names the Worker's methods, for a page that loads the Worker part when it is first needed.

## Elsewhere

An agent, a service or a terminal opens the ledger with `openLedger`, and calls `money(ledgerMoney({ ... }))` with `namluMoney` for the window. Processes and tabs that sign with one key take turns by themselves: in a browser by its locks, elsewhere by a file for the key in `~/.local/state/namlu/keys`. If that can't be written, nothing is signed (`no_lock`); `alone: lockFile(path)` (`@namlu/money/lock-file`) sets another place. Containers or computers that share no such directory can't take turns, so give each its own key. `checkReceipt` and `checkCertificate` check a payment and who made it, without the ledger or Namlu.

## For the members of ku's treasuries

`namlu-ku` runs on a member's own computer: `key` makes their key, `ledger` reads ku's ledger and says who holds what, `show` and `approve` are for proposals. `public` and `change` are for those who govern the ledger: they change its rules together, each from their own copy of `ku.json`. It believes nothing Namlu's server says. How ku's ledger is made and where a member gets the program is in [Deploying Namlu](https://github.com/werg/namlu/blob/main/docs/deploy-namlu.md#real-ku).

On a ledger that Namlu orders in a Space's own database, `orderedMoney` from `@namlu/money/ordered` gives the same calls, and `together(statements, act)` writes a payment and the app's rows in one transaction ([pages protocol](https://github.com/werg/namlu/blob/main/docs/pages-protocol.md#logs-that-namlu-orders)).

## Building it for pages outside this repository

`node build.mjs [folder]` writes a package: `page.js` (about 5 kB), `worker.js` (about 600 kB, with the ledger's program in it; it uses the page's own `@chronolog/peer-session`, of the same minor version), and `alone/`, the same Worker part with everything it needs beside it, to load by its address. `npm pack` the folder, or serve it. It is not published.
