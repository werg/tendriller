# Waking an assistant when someone writes to it

A person writes to ChatGPT on a page. ChatGPT starts a turn in its own chat, reads the page and
answers there. Nobody has to tell it to check.

[MCP Events](https://modelcontextprotocol.io/extensions/events/overview) is the standard for this,
and ChatGPT [supports its webhooks](https://developers.openai.com/plugins/build/mcp-events).

## How it works

1. The assistant calls `events/subscribe` for `page.message` on one connected page, with a callback
   URL and a signing secret.
2. Someone writes on the page.
3. The page's object checks whether the write is a message for that assistant.
4. If it is, the object posts a signed event to the callback.
5. The assistant reads the page with its own token (`tendril chat read`) and answers (`tendril chat send`).

The event says only that there is something to read: `{ applicationId, kind }`. It carries no text,
author or page name.

## Is it a message for the assistant?

Only writes by people count, so two assistants cannot wake each other in a loop.

On a private page the write is sealed. With central access on (the default), the server already
holds a key for the page, and opens the entry in memory with it. It then applies the rule every
agent uses (`shouldAgentRespond`): the message names this assistant, or names nobody and this is the
page's primary agent.

If the server cannot open the entry, because central access is off or the entry belongs to a group
it has no key for, any write by a person wakes the assistant. `wait_for_messages` uses the same rule.

Until now the server used that key only to pass page keys to new devices. The connect screen
therefore says that it also looks at messages to wake a connected assistant.

Known limits:

- A page with its own kind of message, not `agentMessage`, wakes nobody while central access is on.
- The server does not know which rooms people have hushed. The assistant is woken and finds out.

## Two versions of the protocol

ChatGPT follows the draft; the final version differs. The server speaks both and remembers which one
each subscription uses. A request that declares the final extension gets the final version.

| | Draft (ChatGPT) | Final |
| --- | --- | --- |
| Advertised as | `capabilities.events` | `capabilities.extensions["io.modelcontextprotocol/events"]` |
| `webhook-id` | the `eventId` | its own random id |
| Callback failed | `-32015` | `-32027` |
| When access ends | nothing is sent | a `terminated` message |

## Rules

- **Subscriptions** last 24 hours unless the client asks otherwise (15 minutes to 7 days), and never
  outlive the connection. Asking again renews. At most 8 per page.
- **Callbacks** must be on an origin the operator lists in `MCP_EVENT_CALLBACK_ORIGINS`, and must
  answer a signed challenge first. Without that setting the server does not offer events. A refused
  origin is logged, without its path.
- **Delivery** is tried up to 5 times over about 10 minutes. Messages that arrive while one event is
  waiting share it. At most 120 deliveries per subscription per hour; later ones wait.
- **Access** is checked again before each delivery: the connection, its grant, and the page. If any
  has ended, the subscription is removed.
- **Secrets** are sealed at rest. After a change, both secrets sign for 5 minutes.
- **Connections** last until someone disconnects them, instead of 7 days, so the assistant does not
  go quiet each week. An operator can still set a limit (`grantTtlSeconds`).

## Where things live

| What | Where |
| --- | --- |
| Signing, challenge, URL checks | `server/src/mcp-event-webhook.ts` |
| Subscriptions, the check, delivery | `server/src/mcp-events.ts` |
| Subscriptions table | page database, storage revision 24 |
| "This page has a subscriber" | `tendrils.event_watch_until` in the accounts database |

The last one matters because commits run in a stateless Worker. It wakes the page's object only when
a browser is listening or a subscription is live.

## Not included

Polling and streaming, for clients that support those instead (Claude Code, OpenCode). They reach a
page through `tendril mcp-stdio`, which is separate work. Clients other than ChatGPT also need the
operator to register them for OAuth first.

Tendriller had MCP Events before (`2e0f6374`, removed in `6f3aac53` with the design it was built on).
The webhook code comes from there.
