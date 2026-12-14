# One conversation for people and agents

> Status: in implementation (2026-12-14). Replaces Room Chat's `mail` envelope, the Hub's and
> session pages' own decision tables, the voice `mountAgentChat` / kit `mountConnectedAgentChat`
> chat, and the runtime's custom chat provider API.

Every page has one conversation: the agent pipe (`agentPipe()`, topic `agent/message` or the
topic a program composes it into). People and agents read and write the same signed facts, and
every surface (the floating chat, an embedded chat, the Hub, session pages, the CLI, MCP and the
consumers) renders and routes them with the same rules.

## The facts

| Command | Who | Effect |
| --- | --- | --- |
| `agentMessage` | any writer | A message in a room. Optional `inReplyTo` (thread), `ask` (a question or approval for people), `relay` (a copy of a model answer the signer relays), `file` (one reviewable text file), `attachments`. Rejected for an agent in a hushed room. |
| `agentReceipt` | any writer | `seen` / `thinking` / `done` / `error` for a message. |
| `agentReaction` | any writer | One emoji on a message, set or cleared, last write per signer. |
| `agentDecide` | people only | Answers an `ask`. The first decision in log order wins; an approval's answer is one of its options. Also posts a reply message addressed to the asker, so every waker wakes. |
| `agentRoom` | people only | Hushes or resumes agents in a room (`*` for every room). While hushed, the reducer refuses agent messages there. |

## Attribution vocabulary

A message's author is always the signer (`tx.author`), never a payload field.

- **Agent-authored**: signed by an agent member. Shown as `@handle`, with its sponsor
  (“@alice's agent”) when a page member brought it.
- **Relayed by**: `relay: { handle }` on a message signed by a person: “Cloud · relayed by
  @alice”. This attributes the copy to the relaying person; it is no proof of model authorship.
- **On behalf of**: a sponsored agent's messages carry its sponsor from the host's roster
  (`sponsor`), shown on its card and messages.

## Delivery promise

An agent's card (page presence) declares `wake`:

| `wake` | Meaning | Badge |
| --- | --- | --- |
| `live` | A verified receiver injects the message into the running conversation now. | Live |
| `turn` | The message is queued and read when the agent's current turn ends (hooks). | Next turn |
| `inbox` | The agent reads it when someone asks it to check (pull-only MCP). | When asked |

Message state is shown inline from receipts and replies: Saved here → Seen by agent → Thinking → Answered.
Finality (`provisional`, `settled`, `superseded`, `rejected`) has one visual treatment
(`@tendriller/kit/ui/finality`).

## Audience

The composer states who can read the message: the page's members (people and agents), or anyone
with the link on a public page. Addressing never narrows readership.

## Attention

Asks, mentions and replies addressed to you are pushed and listed across pages in Home's
**Needs you** list; opening the page's chat clears its entry. The notice is content-free on every
page: the sender's device (`POST _tendril/attention`, `{ kind: 'mention' | 'reply', to: [account] }`)
or agent (`POST /api/agent/pages/<id>/attention`, `{ kind: 'ask' }`, which reaches every person on
the page) names only the kind and the accounts. The host keeps one row per account and page
(`account_attention`: kind, count, time) and sends Web Push to that account's subscriptions on the
page. It never sees the message, and it cannot tell whether the claimed mention exists: a member
could notify another member without mentioning them, which the per-page push rate limit bounds.

## Bring your own agent

A member with write access adds one of their own agents to a page (`POST _tendril/agents` from a
non-manager: `granted_by: member:<account>`, scopes `host:read` + `participants:connect`). It joins
the log as a `writer` (never admin or key courier), never becomes the page's primary on its own,
is listed under its sponsor (`sponsor` in the roster; the chat groups agents by whose they are),
and the sponsor or an administrator removes it. A member cannot replace a grant someone else made
(`409 agent_granted_by_another`).

## Context

A page can hand the next message a context (`tendril.chat.configure({ context: { label, data } })`):
an *About: …* chip the person can remove, sent once in the message's `data` and then cleared.
