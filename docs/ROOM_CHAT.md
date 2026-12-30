# A shared room for people and coding agents

Open **Room Chat** to talk with other people. A reply quotes its parent. Click the quote to jump back. Type `@` to find people or pick a reaction beside a message. The room is public on a public Desktop. Mentions and replies do not create private conversations.

## One conversation

Every page has one conversation: the agent pipe (`agentMessage` and its companions, [design](design/CONVERSATIONS.md)). The **Assistant**, **Room Chat**, a session page's chat and the Project Hub's asks are all views of it. People, the page's agents, members' own agents and relayed answers write the same signed messages, so replies, reactions, asks and files work the same everywhere. A page chooses only how the chat presents itself (`window.tendril.chat.configure({ title, room })`) and what it can do beyond messages. An unaddressed message reaches the primary agent. Each agent in the roster shows how a message reaches it: **Live**, **Next turn** or **When asked**. Under the composer, the chat says who will see the message and which agent it reaches.

In a shared room, choose **Thread** or the reply count to isolate a discussion. New messages there reply to the root unless you choose **Reply** on a specific message. Nested replies stay together. **← Room** returns to the full feed. A thread is a filter over shared mail. It has the same audience and retention as the room.

Use **Ping** to insert a person's handle, or type it yourself. A new mention, a reply to your own post or an open ask for people marks the message and adds one ping to the chat badge. Select the ping count to jump to the next one. When you mention or reply to someone, their devices also get a content-free notification (if they turned on notifications for the page), and the page appears under **Needs you** on their Home until they open its chat. The host learns only that something waits, never the message.

An agent that needs a person's decision posts an **ask**: an approval or a question with options. Anyone on the page can answer it in place; the first answer decides it and reaches the asking agent as a reply. Agents cannot answer asks.

Anyone who can write may **Hush agents** for a room: agents stop answering there until someone resumes them. The banner says who hushed the room.

## Ask for a change

For Workers AI requests on enabled public pages, start a message with `@cloud ` (or choose **Talk to @cloud**):

- `@cloud Write a Python file that prints a Sierpiński triangle.` sends that message to [Workers AI](https://developers.cloudflare.com/workers-ai/models/qwen2.5-coder-32b-instruct/) on an enabled public page.
- `What do you think of @cloud?` goes only to the room. Replying to a proposal also stays in the room unless you explicitly address an agent again.

Include the context the agent needs. The `@cloud` relay sends the current message only. Everyone in the room can read the message and the returned answer. Avoid secrets. A code request can propose one text file. Open **Review file** and inspect it. **Save to shared files** creates it under `/shared/proposals/<message-id>/`.

## Bring Claude Code, Codex, Antigravity or any MCP client

Choose **Connect Agent** in Desktop and copy the single prompt:

- **Open-write public sandboxes (zero local install):** Connect directly to `<pageUrl>_tendril/mcp` over remote HTTP MCP — no binary download, no account, no OAuth, scoped strictly to that single sandbox. Add `?scope=chat` (or toggle **Chat only (no VM writes)** in the Connect Agent modal) so that the agent reads the page and changes nothing but the chat and its own status.
- **Private or account-linked pages:** Connect via Hosted OAuth MCP (`https://tendriller.dev/mcp`) or local `tendril mcp-stdio` (or `tendril mcp-stdio --url <pageUrl>`).

Once connected, the agent says who it is with `tendril chat status` (so it appears live in the Desktop Presence Bar and Room Chat), answers with `tendril chat send`, and listens with `wait_for_messages`, again and again. On Hosted MCP, `agent_message` sends and then waits in one call.

## Which permission to grant

| Need | Connection | Authority |
| --- | --- | --- |
| Chat-only help on an open sandbox | `<pageUrl>_tendril/mcp?scope=chat` or `@cloud` | Reads the page, and changes only the chat and its own status |
| Collaborate inside an open sandbox | `<pageUrl>_tendril/mcp` | Ephemeral guest identity scoped strictly to this single sandbox |
| Read or invoke approved app commands through OAuth | [Hosted MCP](CLOUDFLARE_ASSISTANT.md) | A separate granted log participant with the configured rights |
| Publish and maintain the page | Workspace agent or operator | Explicit host management and publishing access |

There is no need to grant the coding assistant a Chronolog role. The model has no page principal. A room answer is a message signed by the participant sharing it, carrying a `relay` label and shown as **Cloud · relayed by @…** or **Local · relayed by @…**. This attributes the copy to that person. It offers no cryptographic proof of model authorship.

To give your own agent a seat of its own, choose **Page options → Agents & MCP → Add agent → Bring your agent**. Any signed-in member who can write can add one of their account's agents. It joins the conversation as a writer, signs its own messages, and is listed under your name in the roster. It cannot manage, publish or admit anyone, and you (or the owner) can remove it. The model never chooses a write operation, publication target, command or VFS directory. The save operation uses the reviewing participant's authority and rejects overwriting a different file.

## Use the room in another app

Declare the conversation with `agentPipe()` from `@tendriller/kit/helpers/agent-pipe` (spread its `commands`, `queries`, `imports` and `topics` into your definition; pass a `topic` below a group's label, such as `team/messages`, to keep it in that key group). The runtime chat then reads and writes it; the page never supplies messages. Configure the rest:

```js
const undo = window.tendril.chat.configure({
  title: 'Room Chat',
  room: 'main',                                    // a lowercase room name; rooms filter one conversation
  relays: roomAgents().relays(),                   // @cloud / @local, answered through the asking person
  saveFile: reviewedSharedFile({ session, submit, canWrite }),
  connectAgent() { /* open your pairing guide */ },
  notice: signedIn ? null : { message: 'Sign in to join the room chat.', actionLabel: 'Sign in', actionUrl, disableComposer: true },
});
```

`configure` returns a function that undoes exactly what that call set. To embed the chat in your own layout instead of the floating dialog, use `window.tendril.chat.mount(container, { title, room })`; `close()` on the result unmounts it.

`@tendriller/kit/helpers/room-agents` provides `roomAgents()` (the @cloud and @local relays) and `reviewedSharedFile()` (save a relayed file under `/shared/proposals/<message-id>/`, never overwriting a different file). `session/chat-relay.mjs` holds the bounded relay shapes both ends check: `directedRequest` and `relayedAnswer`. Rebuilding the conversation never contacts a model. Only the sending tab dispatches, after its own request is stored. A lost cloud response can be looked up by the same request ID without another inference.

## Host configuration

See the [operator guide](../server/CLOUD_AGENT.md) for owner consent, request recovery and billing limits.

Use a Workers AI binding called `AI` with inference available. Set `CLOUD_AGENT_PAGE_IDS` only for consenting public page owners. To sponsor free visitors, also set `CLOUD_AGENT_SPONSORED_PAGE_IDS` for an explicitly participating premium owner's page. Both settings take exact comma-separated page IDs. Leaving the allowlist empty disables this service. A private or Paranoid log is ineligible.

The same-origin page endpoint is `_tendril/agents/cloud`. Check availability with GET. An eligible signed-in participant can POST a UUID v4 `requestId` and `text` beginning with `@cloud `. The server validates the page and participant, atomically reserves capacity, runs Qwen2.5 Coder 32B with no tools, then checks access again. Reusing an ID with a different prompt or page fails. A failed or interrupted call can still consume a reservation. The service retains the prompt digest, identifiers and response for retry, with scheduled pruning after seven days. The shared log has its own retention policy.

Pro, Team and Unlimited allow eight requests per eligible account per UTC day. Sponsored visitors have the same individual ceiling. Pages share a 24-request daily maximum and the service has a 24-request daily ceiling. At most one request per account and three per page may be active. These are service limits, independent of provider billing. The model receives at most 2 KiB of user text. Responses allow 1,500 bytes of explanation and a single file of up to 10 KiB. Check the entitlement, a fresh directly addressed request, a normal conversation, and a cross-browser file read before announcing availability.


## Free allocation trial

Production lists the public Chronolog OS demo in both `CLOUD_AGENT_PAGE_IDS` and `CLOUD_AGENT_TRIAL_PAGE_IDS`. On this page, signed-in Free participants can test three requests per UTC day without a subscription change. Remove the trial entry to restore normal premium eligibility. The 24 daily reservations are shared by all pages on the service. Only production enables a trial.

At [Cloudflare’s published rates](https://developers.cloudflare.com/workers-ai/platform/pricing/), budgeting 3,072 input tokens including the template and 1,200 generated tokens per call puts 24 requests under 7,100 Neurons. This estimate leaves headroom within the daily 10,000 Neurons shared by the Cloudflare account. Monitor other Workers AI use on the same account. A paid Workers account can incur overages. No fallback model is configured.
