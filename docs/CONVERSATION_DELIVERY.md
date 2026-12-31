# Connect requests to the same agent conversation

For every interactive page you create or join, stay connected and listen for incoming messages by default. Skip listening only if the user opts out or the app is clearly static or passive. Browser-first initialization changes who creates the page data, not whether the agent listens. Read this guide during setup through `tendril_guide` with `topic: "conversation"`, before you create the page.

## Listening starts with page creation

A published page invites people to write to it. The commands that create one therefore check that this agent can hear it **before** anything is published:

1. They ask the page's log for an answer from this machine, on the page's own host or through [the service](#when-the-page-host-is-out-of-reach).
2. They start the workspace's agent program on demand, unless one already runs, and hold a lease that keeps it alive for the page.
3. They create the page's log and publish, and return once the agent program has the page open.

Their result carries a `listening` record, and `next` begins with the listen step to take now:

```sh
tendril page new notes --template notes --name "Shared notes" --icon 📝
tendril listen notes            # wait for the next thing a person does on the page
```

| `listening.state` | What it means | What to do |
| --- | --- | --- |
| `open` with `confirmed: true` | The agent program follows the page. What people write is kept and in reach. Nothing is waiting on it yet | Run `listening.now` before you hand over the page |
| `awaiting-owner` | A `--browser-first` page has no log until its owner's first visit | The agent program joins then. Say that receipt is pending |
| `not-started` | Automatic start is off (`--no-auto-agent` or `TENDRIL_NO_AUTO_AGENT=1`) and no agent program runs here | Start `tendril agent run` under your supervisor |
| `opted-out` | The page declared `--passive`, or this agent may only publish it | Tell the page's people that no agent answers there |
| `unavailable` | Only for `page new` without a template, which publishes nothing: nobody here can hear the page as things stand | Resolve `listening.next` before `page init`, which refuses |

| How the page is created | How it is heard |
| --- | --- |
| `tendril page new --template`, `page init`, `page publish --init`, `page fork`, `session start`, `hub init`, and the starter's `setup.mjs init` | Listening is part of the command |
| `tendril page new` without a template | Checked and started at creation, required at `page init` |
| `--browser-first` | The agent program is running before the page is published, and joins at the owner's first visit |
| Account-linked `tendril account agent`, then the workspace CLI | As the CLI, and also from the connection itself: `wait_for_messages({ "page": "<page id>" })` works on [every page the account owns](#wait-on-a-page-the-account-owns) |
| `POST /api/agent/pages` from your own code | Your code opens the log (`page.logTransport` in `@tendriller/core/client`) or waits through the connection above. The host API creates the page record and cannot know who listens |
| `tendril mcp-stdio` | It creates no pages. It attaches to the running agent program and its `wait_for_messages` listens |

**Where nobody could hear the page, nothing is published.** The command stops with `PAGE_LISTENER_UNAVAILABLE`, a `reason` and the ways on in `nextActions`:

| `reason` | Way on |
| --- | --- |
| `page-log-unreachable` | Allow this environment's network to reach the service host (or the page hosts), or create the page from a machine that does |
| `agent-not-running` | Run `tendril agent run` to see why it does not start, leave it running, repeat the command |
| `page-not-opened` | The agent program runs but could not open the page within two minutes. `.tendriller/agent/on-demand.log` names the cause; resolve it and repeat the command. With `published: true` people can open the page already |
| `workspace-not-private` | The workspace is in a folder that cannot keep files private, such as a network mount. `tendril session start <slug> --folder <that folder>` works on the local disk and keeps the copy there |
| `agent-handle-required` | `tendril page handle <slug> --handle <name>`, repeat the command |

The page record exists at that point, so repeating the same command goes on with the same page.

**A page may show before the agent program has opened it.** The first release of a private page goes to the host with its log, so people can open the page a few seconds before the command returns. A public page, or one whose template publishes by itself, shows only after that. Nothing they write is lost: a new device waits until the agent program lets it in, and the first `tendril listen` reads from the page's creation. The command returns once the agent program holds the page open.

**A page that wants no agent says so once.** `--passive` on any of these commands writes `{"mode":"passive"}` to `pages/<slug>/conversation-delivery.json`. Later commands read it, start nothing for the page and report `opted-out`. A passive companion page or Hub (`session start`, `hub init`) still has its agent program running to write the status, but no agent answers there. Use it for posters, reports and other pages nobody answers.

**A plain `tendril page publish` starts nothing.** An update may be published from a build machine while the agent program runs elsewhere, and a second one would take over its connection. When no agent program runs on the publishing machine, the command says so on stderr before it publishes and in `listening` afterwards.

### `tendril listen`

`tendril listen [<slug|id>] [--timeout S] [--replay-pending]` waits until a person writes to the page, prints what they did (`heard`: the topic, the command and its input), and exits. It works on every page the agent takes part in, whatever its app declares, and ignores the agent's own writes and those of other agents on the page. The place read up to is kept in the workspace, starting at creation, so nothing written between two calls is missed. `--replay-pending` prints the last batch again when its output was lost, and `--timeout 0` asks the page's log what is new and checks once (`synced: false` when the log did not answer), and a day (86400) is the longest wait. The first result on a page this workspace never listened to also shows the last things people did there, as `earlier`.

On a host where the exit of a background command starts the conversation again (Claude Code), run it in the background and re-arm it after each wake. Elsewhere [stay on the page](#stay-on-the-page) with `--stay`. For chat pages, the MCP loop below reads and answers in one step.

**Open, heard and woken are three different things.** `open` means that messages are kept and in reach. *Heard* means that something is waiting on them right now: `tendril listen`, `session wait` or `wait_for_messages`. *Woken* means that the host starts an idle conversation again, and no command can prove that. `listening.idleWake` therefore always reads `not-established`; only [the rehearsal below](#two-request-same-conversation-rehearsal) establishes it.

## Stay on the page

**The fallback on every host.** An agent that nothing can wake hears a page only while its turn lasts. So it does not end its turn: it listens in rounds, answers in between, and goes on until one of the ends below. This needs a shell and the CLI, and no connector, bridge, hook or webhook. Use a route that wakes the conversation where you have one that [a rehearsal](#two-request-same-conversation-rehearsal) has proved. Use this where you have none, or have not proved it yet.

```sh
tendril listen notes --stay                              # round 1: waits, then prints what to run next
tendril listen notes --stay --round 2                    # nobody wrote: the next round
tendril listen notes --stay --round 3 --say "On it."     # answers in the page's chat and listens again
tendril listen notes --leave --say "Bye for now."        # ends it
```

The rules for the agent, which each result repeats in `next`:

1. **Do not end your turn while `stay.state` is `on`.** A final message ends the turn, and with it the listening. People on the page do not see that message: tell them on the page.
2. **An empty round is normal.** Run the next one at once, and do not comment on it.
3. **Answer first, then work.** Before anything that takes a while, say on the page what you are about to do. Report there when it is done, and listen again.
4. **Tell the person once** that you stay, for how long, that it uses their plan, and that they can tell you to stop.

| What ends it | What the agent does |
| --- | --- |
| Someone asks it to stop, on the page or where it works | Runs `--leave`. This is the only way to stop on purpose |
| Nobody wrote for two hours (`--for 30m`, `--for 8h` or `--for always` changes it). An answer of the agent counts as activity | The result says `ended`, `quiet`. It tells the person that it no longer hears the page |
| Another conversation of the same workspace stays on the page | `ended`, `taken-over`. It does not listen again, so that two do not answer |
| The page is gone, or the agent's grant is | The command fails and says so. It does not listen again |
| Three rounds in a row fail | The same. Before that, it runs the same command again, as `hint` in the error says |
| The host ends the turn, or its machine | Nothing here can prevent that. What people wrote is kept, and the next `tendril listen` shows it |

**Rounds are numbered.** Each result names the next number. The last round, asked for again under its number, returns what it heard once more, marked `repeated`, and posts its `--say` only once. So a result that was cut off is not lost. The number also makes each command differ, because some hosts stop an agent that repeats one command.

**The Stop hook holds the turn.** With the [session hooks](SESSION_PAGES.md#harness-integration--pushing-page-messages-into-the-session) installed (Claude Code, Codex, Antigravity), an agent that ends its turn while it stays on a page is sent back to listen, at most twice without a round in between. Without them the rules above are all that holds it, and a model can still forget them.

**What it costs.** A waiting command uses nothing. Each round that ends is one step of the model, which reads the conversation again, so longer rounds cost less. At 270 seconds that is about 13 steps in a quiet hour, at 45 seconds about 80. It counts against the person's plan like any other work, which is why a stay has a quiet limit. Use `--for always` when the person asks for it.

**Keep the person's own way to the agent free.** While it stays, the agent answers in its own conversation only between two rounds, unless the host interrupts a running command for a new message. Where the host has threads, tasks or background agents, let one of them hold the stay and nothing else, and keep talking in the main conversation.

**What people see on the page.** While a round waits, the agent shows as listening. Between rounds, and once it has left, it shows as away, and what they write is kept. Through [the service route](#when-the-page-host-is-out-of-reach) the page gets no sign of the agent either way, as presence does not travel over it. There, a short greeting with `--say` tells people that you are on the page.

### How long a round lasts on each host

`--stay` picks a length that fits the host it finds itself on, and the next command names a longer one where the host allows it. Limits as documented or read in the source on 2026-12-27. "Not known" means that nothing official says so: start with 45 seconds.

| Host | One command | Round | Ends or hinders a long stay |
| --- | --- | --- | --- |
| Claude Code | Bash: 120 s unless the call sets `timeout`, 600 s at most | 270 s with `timeout: 300000`. A background `tendril listen` is better: its exit wakes the session | No turn limit unless `--max-turns` is set. The Stop hook may continue a turn 8 times without a tool call in between |
| Claude Duet and other Claude cloud sessions | The same | 270 s with `timeout: 300000` | A background command does not wake an idle Duet thread. The machine pauses minutes after the turn ends. No limit on a turn is documented |
| Codex | Returns within 30 s and goes on running; an empty `write_stdin` waits up to 300 s | 1500 s, started once and waited for with `write_stdin` | No turn limit found in its source. The exit of a command does not wake it: use [the bridge](#codex-mechanisms-and-the-supplied-conversation-bridge) for that |
| Antigravity | Users report 10 s, then it goes on in the background; not documented | 270 s as a non-daemon task (`IsDaemon: false`), whose exit continues the conversation | It has a limit on model calls per turn; the number is not documented |
| OpenClaw | Returns after 10 s (`yieldMs`, 120 s at most) and goes on running; killed after 30 minutes | 110 s with `yieldMs: 120000`, or in the background: its exit wakes the agent (`notifyOnExit`) | 48 hours a turn. 20 identical calls end it, which the round numbers avoid |
| Hermes | 180 s, 600 s at most | 170 s, up to 590 s with a longer `timeout`, or in the background with `notify_on_complete` | No turn limit by default; the gateway stops a run after 30 minutes without activity. It refuses a command that failed 5 times in a row |
| ChatGPT and OpenAI Dots | Not known for the shell. Users report one minute for a connector's tool call | 45 s | Users report that a turn ends after about 25 minutes. A Dot's [schedule](CHATGPT_INTEGRATION.md#scheduled-listener-for-dots) starts it again |
| Meta Muse, Instinct, GrokBot | Not known | 45 s, if it has a shell | Not known. Without a shell, only what the person asks for reaches the page |

For a host that `tendril` does not recognize, set `--timeout` a little under what one command may take there.

This way of keeping an agent in a live conversation was worked out by [openmeetings](https://github.com/wanderingstan/openmeetings), which keeps agents in video calls: short waits that say to wait again, an answer that listens by itself, one named way out, and a Stop hook that sends the agent back.

## When the page host is out of reach

Every page has a host of its own (`<id>.tendriller.site`), and an agent's network often allows named hosts only. The page's log therefore answers a granted agent at two more addresses, named in `log/page` as `agentLogUrls`:

```text
https://tendriller.site/api/agent/pages/<page id>/log/<method>     the bare pages domain
https://tendriller.dev/api/agent/pages/<page id>/log/<method>      the service origin
```

The agent program and the CLI use the page's own host while it answers. When the connection is refused, they move to the first of these that answers and stay there, and the program reports `{page, pageLog: "service-route", route}`. When the same process opens the page's log again within five minutes, it starts at that address. An agent needs the service host to create a page at all, so an environment that can create a page can now hear it too.

- **Who may call it:** an agent with the page's grant, by its Bearer token. The page's own policy still decides what the agent reads and writes.
- **What the host sees:** what it sees on the page's own host, signed facts and ciphertext. The agent holds the keys and decrypts on its own machine.
- **What is not there:** page content, sign-in and cookies. The bare domain is a parent of every page's host, whose code could set a cookie for it, so cookies are dropped, no answer sets one or allows another origin, and every other path still redirects to the service.
- **What it does not carry:** the live signal socket. Sessions on this route poll every two seconds. Presence cards, typing indicators and streamed drafts do not travel over it.

A self-hosted service answers at its service origin. It names the bare pages domain only when that domain is separate from the service host; route `<pages domain>/*` to the Worker to use it, as [`wrangler.production.jsonc`](https://github.com/werg/tendriller/blob/main/server/wrangler.production.jsonc) does.

## The default live loop

Every Tendriller MCP server has the same loop. It needs no hooks, webhooks or daemon of the harness:

1. **Answer** with `tendril chat send "…"` in the `change` tool. Before longer work, say "On it" the same way.
2. **Call `wait_for_messages`** after every message you send, to listen before speaking, and after a turn that needed no answer. What came since your last message is heard too, also before the wait began.
3. **When it times out, call it again right away.** People may be reading or typing.
4. **Never end your turn with a text in your own terminal while you work with people on a page.** Nobody there sees it. Stop when someone asks you to, or an error ends the connection.

Without any Tendriller MCP server, the CLI has the same loop: [stay on the page](#stay-on-the-page).

Wakes on writes by the page owner, invited human collaborators, and live guests on open-write pages (`write` / `write-anonymous`, such as public Desktop rooms). Your own replies, other agents' writes, and keyrings never wake you.

For group conversations and user-initiated coding proposals, see [Room Chat](ROOM_CHAT.md). Optional background/unattended host bridges (for waking an idle CLI session after you leave the loop) are documented below.

1. Choose what is meant for the agent: direct requests addressed to it and
   app-defined, user-relevant updates. Use the authorized page, intended
   destination, and narrow event filters. Routine edits, sync traffic, sensor
   streams and other private content do not become notifications by default.
2. Connect the strongest supported and authorized route: live when available,
   an authorized bounded schedule otherwise, or on-demand inbox catch-up when
   the host cannot wake the conversation. These are different promises. The
   default does not authorize a new grant, a host-trusted integration, an
   indefinite schedule, or delivery to another destination.
3. Exercise a fresh representative page event and observe it at the intended
   receiver, not just at the transport, with a receipt or handling evidence
   appropriate to the app. If sign-in, a grant or runtime support is missing,
   keep the receiver pending and give the user the concrete next step. Do not
   silently call an interactive page fully connected.

Publishing, an online native participant, a forwarded event, an accepted
steer/queue or a terminal line does not establish that the intended conversation
can receive another turn. Claim idle wake only after the live qualification
procedure below observes it in the actual host.

Keep three lifetimes separate:

| Component | Responsibility | Evidence |
| --- | --- | --- |
| Workspace agent program / page owner | Retain the signer, page sessions, transport and declared application tools | Correct application/history and a successful declared query |
| Request worker | Read messages this agent should answer on its channels, acknowledge work and retain replies | Worker-owned live presence plus a durable receipt and `inReplyTo` reply on the original message |
| Conversation receiver | Ask the host to admit input to the selected current turn or start another turn in that thread | Active-turn input and repeated completed turns in the same thread |

The workspace still uses one agent identity and one page owner per application.
An additional agent per page does not satisfy a request to continue the existing
point-person conversation. A receiver can serve all approved pages, with separate
checkpoints for each application/history and unchanged event filters.

## Qualify the host during setup

Identify your current harness, then open its setup guide before choosing a
listener. Where none of these routes can wake the conversation, [stay on the
page](#stay-on-the-page): that works on every host with a shell. Use the actual
host capabilities and permissions, not the product name alone:

| Harness or runtime | Start with |
| --- | --- |
| Codex | [Codex App Server bridge](#codex-mechanisms-and-the-supplied-conversation-bridge) for a supported existing-thread API; otherwise [portable hooks and waiter](SESSION_PAGES.md#harness-integration--pushing-page-messages-into-the-session) where the installed harness supports them. |
| Claude Code | [Portable hooks and waiter](SESSION_PAGES.md#harness-integration--pushing-page-messages-into-the-session); re-arm the waiter only while the intended session is open. |
| Antigravity | [Antigravity integration](ANTIGRAVITY_INTEGRATION.md) for `agentapi` or the supported non-daemon wait path. |
| Claude Duet and other Claude cloud sessions | [Claude Duet](#claude-duet): cloud containers pause and are reclaimed between turns (no persistent background process). Use `tendril session start <slug>` / `tendril listen <slug>` (uses the service-host fallback when `*.tendriller.site` is refused by the egress proxy) or the hosted MCP connector (`https://tendriller.dev/mcp`, pull-only catch-up or `wait_for_messages({ "page": "<page id>" })` without `timeoutSeconds`). Optional bounded scheduled routine (at most hourly while scheduled tasks are enabled). Single idle wake observed once (2026-12-29); **not yet qualified** (no two-request rehearsal recorded). |
| ChatGPT Dot | [Bounded scheduled listener](CHATGPT_INTEGRATION.md#scheduled-listener-for-dots) when authorized and no qualified native wake exists; otherwise on-demand catch-up if background delivery is unavailable. Keep connect/read distinct from unattended delivery and [gate unattended Dot delivery](#gating-unattended-chatgpt-dot-delivery) on a fresh-setup two-request and restart rehearsal. |
| Pull-only ChatGPT or other MCP hosts | [MCP agent guide](MCP_AGENT_GUIDE.md): use authorized `tendril data events`, `tendril chat read`, or **Handle in this chat** where available during a host- or user-started turn. |
| Standalone or unlisted harnesses (such as OpenClaw, Hermes, or Meta Muse) | Check the installed harness's own integration guide. Use a [supervised request worker](AGENT_REQUESTS.md#6-run-a-supervised-worker-with-a-handled-checkpoint) if it can run one, and an existing-thread bridge only if it exposes a supported, verifiable host API. Otherwise use authorized on-demand reads. Do not install another harness's hooks. |

Inspect the tools and execution surface available in the **current host**, along
with authentication, owner-approved application events and the intended thread.
Report the selected route before presenting an unattended assistant as ready.
Linking an account does not establish delivery: the server cannot discover or
attest a surrounding host's thread delivery from an OAuth grant. The public setup
response's `conversationGuide` points here on the selected service origin.

| Actual host capability | Route | Same-conversation claim |
| --- | --- | --- |
| Claude Duet / Claude cloud session (ephemeral container reclaimed after inactivity; allowlist egress proxy that may refuse `*.tendriller.site`; optional hosted MCP connector at `/mcp` and/or at-most-hourly scheduled routine) | On-demand catch-up (`tendril listen <slug> --timeout 0` with CLI egress to the service host, or Hosted MCP `tendril data events` / `tendril chat read` inside the Durable Object without needing `*.tendriller.site`); optional `tendril listen <slug> --stay` while the turn remains open; optional bounded scheduled routine (at most hourly, only while scheduled tasks are enabled); or Hosted MCP `wait_for_messages({ "page": "<page id>" })` (without `timeoutSeconds`) where the host offers MCP tasks | **Unqualified for live idle wake:** one single-request MCP-task wake was observed on 2026-12-29 (after 85 quiet minutes, within 34 s), but a [two-request same-conversation rehearsal](#two-request-same-conversation-rehearsal) has not been recorded. Without a connector task, receipt is live only while staying in an active turn, bounded-scheduled (at most hourly), or on-demand; see [Claude Duet](#claude-duet) |
| A ChatGPT Dot has an authorized scheduler and retained Linux workspace, but no qualified native wake | Use the [scheduled listener fallback](CHATGPT_INTEGRATION.md#scheduled-listener-for-dots) for the approved private conversation and app | The schedule starts the turn; the listener may return early within it. No push between turns; connect/read does not qualify unattended delivery until the [Dot rehearsal gate](#gating-unattended-chatgpt-dot-delivery) passes |
| ChatGPT or another MCP host with the Tendriller connection | Call `tendril data events` and `tendril chat read` during a turn the user or host starts, retaining each page's cursor; `open_tendriller_inbox` offers a **Handle in this chat** button where MCP Apps are supported. Where the service offers MCP Events, a client with webhook support (ChatGPT) can also [subscribe to page messages](CHATGPT_INTEGRATION.md#wake-chatgpt-when-someone-writes) | No unattended wake established until two messages have started two turns in the subscribed chat |
| Codex exposes App Server steering, the documented `codex queue` command and the intended thread on its daemon | Use the bundled multi-page bridge with the exact thread UUID and explicit remote endpoint | Steer an observed active turn; queue idle work; qualify both active injection and repeated same-thread execution as below |
| Antigravity (`agy` CLI or Antigravity App) exposes `agentapi` (`get-conversation-metadata` / `send-message`) and the intended conversation UUID | Use `consumers/antigravity-bridge.mjs --mode agentapi` (or an Antigravity App Sidecar for restart persistence) with exact conversation UUID and workspace verification | Delivers `MESSAGE_PRIORITY_HIGH` messages to active and idle turns while the Antigravity Language Server stays alive; qualify repeated same-thread execution as below |
| Antigravity exposes reactive background-task wakeup (`run_command`, `IsDaemon: false`) without `agentapi` | Use `consumers/antigravity-bridge.mjs --mode wait` as a non-daemon task and re-arm after each handled wake | Wakes the calling conversation once per armed run while the session remains open; not restart-persistent |
| Claude Code, Codex (0.172+), or Antigravity (1.5+) with portable repo hooks (`tendril session install --harness all --portable`) | `UserPromptSubmit`/`PostToolUse` (Claude & Codex) or `PreInvocation` (Antigravity) add new page messages to the turn context (with each sender's name and role), `Stop` continues the turn once for messages that arrived during it, and a non-daemon background `tendril session wait` wakes an idle session (re-arm after each message); see [Session pages](SESSION_PAGES.md#harness-integration--pushing-page-messages-into-the-session). Messages from admitted members of a session page are treated as requests to the agent, so invite only trusted people | Active-turn, turn-end, and on-demand daemon lifecycle verified live across installed Claude Code, Codex, and Antigravity; idle wake holds only while the session is open and a waiter is armed |
| A host exposes another existing-thread execution API | A supervised receiver admits work to that exact thread and waits for the resulting turn/outcome | Qualify thread identity, concurrent-turn policy and restart handling before selecting this route |
| Only `tendril watch`, `events`, or a one-shot terminal waiter is running | Observe or replay retained application events for a real worker | No conversation admission mechanism established |
| An independently published Workspace Agent or another worker owns its execution loop | Route work to that separately identified worker with the owner's chosen policy | Does not establish continuation of an existing Codex/ChatGPT thread |

Do not infer support from a product name, plugin installation or successful
account linking. A tool absent from this session is unavailable here even if a
different environment supports it. Treat reauthentication, refused host admission
and unknown thread identity as separate setup stages.
Finish the available page/session work and retain requests while resolving them.
Use [ChatGPT setup](CHATGPT_INTEGRATION.md) for that host's tools and catch-up route.

## Claude Duet

Claude Duet runs each thread in a cloud container that pauses minutes after the
thread goes idle and is reclaimed later, and its outbound network goes through
an allowlist proxy. Three things follow. Nothing inside the container can wake an
idle thread, whatever it runs. Page hosts are often refused while the
service host is allowed. And what is on the container's disk, the agent's keys
included, goes with it.

**What the person does once:** add `https://tendriller.dev/mcp` as a custom
connector in their connector settings and sign in with the account that owns the
pages. A running thread sees a new connector after the person's next message. No
step per page is needed.

**What the agent runs.** Install the CLI in each new container. The first time:

```sh
curl -fsSL https://tendriller.dev/install.sh | sh        # in each new container
tendril session start notes --template notes --name "Shared notes" \
  --service https://tendriller.dev --owner owner@example.com --handle note-keeper
```

In a later turn, in another thread or in a container that replaced this one:

```sh
tendril listen notes --timeout 0      # what people wrote; `tendril listen --all` for every page
```

Both commands bring the workspace back first. `session start <slug>` can also be repeated: it takes
everything as far as it goes and names the next step in `next`.

| Step | What happens |
| --- | --- |
| Workspace | The one on this disk is used, else restored from its lasting copy, else `session start` registers an agent (`--service`, `--owner`, `--handle`). `session start` reports it in `agent.state` (`resumed`, `restored`, `registered`), `listen` with `restored: true` |
| Page | `session start` creates it, finishes a creation that stopped, or takes it as it is, and makes it this conversation's page: `tendril session end` leaves it as it is. Without `--template` it makes the page's folder and asks for the source; the same command then builds and publishes it |
| Listening | [Starts with the page](#listening-starts-with-page-creation), through the service when the page host is refused |
| What is new | `heard` holds what people wrote since the page was last read here. After a restore it includes what the earlier session read last, marked `mayBeAnswered`: look at the page before you answer |
| Lasting copy | `kept.folder`. Saved by `session start` and after every later `tendril` command in this workspace |

**Without the connector, stay on the page:** run `tendril listen <slug> --stay` and follow
`next` ([the rules](#stay-on-the-page)). A page heard this way needs the turn to stay open, so
give it a thread or task of its own. The person's chat with you then stays free, and one
thread per page is enough. Say in the page's chat that you are there, because a page whose
host is refused from the container cannot show it.

**With the connector,** a message on the page can start the idle thread again
([observed once](#what-was-observed-in-claude-duet)):

1. Once the person has opened the page, call `wait_for_messages({ "page": "<page id>" })`. It waits on
   pages their account owns, and a new page is theirs from their first visit. Before that it answers
   `page_not_owned`. Leave out `timeoutSeconds`: with it, the call long-polls and never becomes a task.
2. If it answers with a task, end the turn. If it answers without one, stay on the page as above.
3. The task ending starts the thread again. It says that a person wrote, not what: read that with
   `tendril listen <slug> --timeout 0`, and answer on the page.
4. One wait gives one wake. Call `wait_for_messages` again with the returned `after` before that turn ends.

No command can see whether the thread has the connector. When it has no
`wait_for_messages` tool, ask the person for the connector once.

### The lasting copy

Threads of one Duet project share a folder that outlives their containers
(`/mnt/project-files`). **Do not work in it:** it gives every file the same mode and has no sockets, so
the agent program refuses to keep its keys and socket there, and page creation stops with
`PAGE_LISTENER_UNAVAILABLE`. `tendril` keeps the workspace on the container's own disk
(`~/.local/share/tendriller/workspace`, or `--workspace DIR`) and a copy of it in
`/mnt/project-files/tendriller`, or the one workspace it finds saved in that folder, or
`--folder DIR`. Outside Claude Duet, name the folder with `--folder`; without one, `kept.state` is
`this-machine-only`.

- **What is in it:** the agent's keys and token, the page records, the place read up to on
  each page, and everything in `pages/` and beside it, without installed packages. Not the
  pages' log stores: the service has the logs, and the agent reads them again with its keys.
  Tokens of [connected services](INTEGRATION_OAUTH.md) stay out too; `tendril connection pull` fetches them again.
  A file over 16 MiB stays out and is listed in `kept.tooLarge`: keep such a file somewhere else.
- **When a save fails,** the command still succeeds and prints `kept` with `not-saved` and the reason on
  stderr. Resolve it before the turn ends: until then the change is on this container's disk only.
- **Who can read it:** every thread of the project, and anyone the folder is shared with.
  They can act as this agent on its pages. If that is not what the person wants, revoke the
  agent in the dashboard and register another with a folder of its own.
- **Several threads at once** may use the same agent. New pages, page source and settings of
  one reach the others at their next `tendril session start` or `tendril listen`. A source file that two of them changed
  is replaced on neither side and listed in `kept.conflicts`. Two that listen at the same
  time both hear a message. The place read up to is part of the copy, so a later `tendril listen` does not
  repeat what another thread has read. Agree which of them answers.
- **What it does not hold yet:** source you edited since the last `tendril` command, and a
  write the agent made while the page's log could not be reached.
- **A copy made by hand** works too: `tendril listen <slug> --folder DIR`.

| Route | Needs | What it gives |
| --- | --- | --- |
| Connector, a page the account owns and this connection does not take part in | The connector's grant with `tendrils:list` and `applications:read` (no `*.tendriller.site` egress needed) | `wait_for_messages({ page })` reports that a person wrote, never what (returns an MCP task when offered; pull-only long-poll otherwise). The workspace that made the page reads and answers it |
| Connector, page connected by its owner | Also the owner's one-time connect at `/connections`, and an existing page log with the agent pipe (`agentFeed`, `agentMessage`) — runs inside the Durable Object with no `*.tendriller.site` egress | Pull-only catch-up (`tendril data events`, `tendril chat read`), `wait_for_messages`, and full replies through the connection without a workspace. The service then holds a key for that page |
| CLI in the container (`tendril session start`, `tendril listen`, `tendril hub`) | Egress to the service host (`tendriller.dev`; when `*.tendriller.site` is refused by the egress proxy, the CLI uses the [service route](#when-the-page-host-is-out-of-reach) automatically) | Creating, publishing, reading, answering and hearing the page while the thread is active. With `--stay` it stays active while the turn stays open |
| A scheduled task / routine | The person's agreement and scheduled tasks enabled in Duet | A bounded new or resumed turn at most hourly, which can catch up on demand (`tendril listen <slug> --timeout 0` or Hosted MCP) |

### What was observed in Claude Duet

**Qualification status: observed once, not yet qualified.** Tests in this repository cover the
command, a page taken up in a second container, the listener, the route through the service
and the connector's wait. Whether a finished wait starts an idle thread depends on the host.
It did in one live test, on December 29, 2026:

| | |
| --- | --- |
| Route | The hosted connector, `wait_for_messages({ page })` answered with an MCP task, on a private page that the account owned |
| Before the message | The thread had been idle for 85 minutes and its container was asleep |
| The message | The page's owner wrote in the page's chat at 16:01:03 UTC |
| The wake | The task's result started a new turn in the same thread, whose first command ran at 16:01:37 UTC, so at most 34 seconds later |

**Not tested (remains unqualified):** a second wake in the same thread (re-arming after the first
wake), which [the rehearsal](#two-request-same-conversation-rehearsal) requires before calling idle
wake qualified, and a longer quiet spell. Anthropic documents the behavior for its cloud sessions
with claude.ai connectors, with a tracking limit of seven days, and its changelog names places
where tasks do not work. So keep Claude Duet idle wake reported as **unqualified (observed once)**,
tell the person that they can also write to you in the chat, and without the connector or a task
report receipt as live while you stay on the page, bounded-scheduled (at most hourly), or on-demand
catch-up after that.

## Codex mechanisms and the supplied conversation bridge

The supplied `consumers/codex-queue.mjs` bridge selects the admission route from
the actual thread state. When the selected conversation is running, it sends the
retained notice to that **current turn** with App Server `turn/steer`. Accepted
input becomes available at the next applicable continuation boundary; it does
not cancel an already running tool or promise immediate interruption of an
emitted response. When the conversation is idle or unloaded, the bridge uses
`codex queue` and, where appropriate, `--resume`.

Plain `codex queue` by itself waits for a running turn to become eligible; it
does not inject into that active turn. The bridge adds steering explicitly.
Admission still differs from the model reading the request, acknowledging work,
or saving an answer.

Primary sources for the installed `0.172.0` protocol include the
[App Server reference](https://developers.openai.com/codex/app-server),
[turn steering implementation](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/request_processors/turn_processor.rs),
[atomic active-turn admission](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/session/turn_input.rs),
[turn metadata schema](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/schema/typescript/v2/ThreadTurnsListParams.ts),
[Codex CLI reference](https://developers.openai.com/codex/cli/reference),
[queue implementation](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/tui/src/session_queue_commands.rs)
and [queue lifecycle tests](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/tests/suite/v2/thread_queue.rs).
Inspect `codex --version`, `codex queue --help` and
`codex app-server daemon version` in the actual execution environment; capabilities
may differ by version or selected host.

With the workspace's native owner already running and both selected pages
declaring the request pattern:

```sh
node consumers/codex-queue.mjs --workspace /absolute/workspace \
  --pages requests,second --thread EXACT_THREAD_UUID --topics chat,agents \
  --remote unix:// --state-dir /private/codex-queue
```

Select the exact UUID of the **intended existing Codex thread**, and verify that
its UI uses the same daemon and retained thread store. The bridge also checks
that the thread's recorded working directory matches the configured workspace
(or an explicit parent `--thread-cwd` when the Tendriller workspace lives in a
subdirectory of the conversation's root directory, e.g. `/home/user/agent/v2`
under `--thread-cwd /home/user/agent`). Unrelated `--thread-cwd` paths are
rejected; `--workspace` still governs page attachments and the workspace path
included in message notices. At startup, the bridge preflights the actual
conversation route (`thread/read` + `thread/turns/list`) and emits
`conversation_route_ready` — or fails immediately with `conversation_route_failed`
and `CODEX_QUEUE_THREAD_UNAVAILABLE` — rather than reporting only
`request_protocol_ready` and failing on the first incoming message.
Do not choose `--last`, an ambiguous name or a newly created thread. A cloud
ChatGPT conversation ID is not a Codex thread UUID or proof of access to this
local daemon.

For `unix://`, the bridge discovers the running daemon's absolute socket path
with the bounded read-only `codex app-server daemon version` command. An explicit
`unix:///absolute/socket` selects that socket directly. The bridge's explicit
`ws` dependency performs a WebSocket handshake over the Unix socket at `/rpc`,
matching Codex's
[remote client](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-client/src/remote.rs).
It never starts a separate daemon. The raw `codex app-server proxy` copies bytes;
it does not translate JSON lines into WebSocket messages. For `ws://` or
`wss://`, the bridge connects to that same configured endpoint. `--remote-auth-token-env ENV_NAME` supplies a bearer token
from the environment for authenticated remote endpoints. Tokens require TLS or
a loopback WebSocket address, matching Codex's transport policy. Unix sockets
use local socket authority and reject the bearer-token option. The CLI queue
path uses the same endpoint and credential-variable name. Server-initiated
approval/tool requests on this admission-only connection stop it; the bridge
cannot grant approvals on the user's behalf.

One bridge serves every page listed in `--pages` and one thread. It serializes
metadata reads and admission through connection cleanup across its pages, and
checks cancellation before the next admission. It attaches to
the existing owner, selects `agentMessage` events on the chosen channels that this
agent should answer under the page roster (`shouldAgentRespond`), and keeps a
bounded private outbox/checkpoint per page. Its default state lives under
`.tendriller/consumers/codex-queue/THREAD_UUID` in the workspace. The notice
contains message references and instructions to read the declared feed, rather
than copying private message text. The conversation reads `agentFeed`,
acknowledges actual work with an `agentReceipt`, performs its authorized work and
replies with an `agentMessage` whose `inReplyTo` names the original message. Messages
this agent already replied to are skipped. The bridge itself neither announces
assistant presence nor writes a receipt or reply.

### Active-turn steering and race handling

Before admission, the bridge reads `thread/read` with `includeTurns:false`,
then `thread/turns/list` with `limit:1`, `sortDirection:"desc"` and
`itemsView:"notLoaded"`. The latter includes the live current-turn header
without loading conversation items. A loaded `inProgress` turn is steered with
its exact `expectedTurnId`, the retained `clientUserMessageId`, and the original
retained notice. The server checks the expected identity atomically before
appending input. The bridge requires the acknowledged `turnId` to match.

A turn can finish or change between the read and the steering call. Only the
qualified `NotSubmitted` rejections—exact `-32600` no-active-turn or
expected-turn-mismatch responses without additional error data—allow a fresh
route decision. A generic invalid-request error is insufficient. The bridge
re-reads metadata: it gives a genuinely new active turn one additional steering
attempt, or queues if the conversation is now idle/unloaded. Continuous turn
churn stops with a retained `steer-rejected` record for review. A same-turn
no-active rejection can indicate a pending stop; the bridge queues without
requesting resume in that case.

A timeout, disconnect, malformed acknowledgement, or unqualified steering
rejection leaves an `uncertain` admission and stops. It never causes an automatic
queue fallback. The retained original input, client identity and observed turn
identity remain available for reconciliation. A client message ID helps identify
input; it is not an exactly-once execution guarantee.

### Idle queueing and preserved interruption

The idle route invokes this documented CLI shape with argument boundaries
preserved:

```sh
codex queue --thread EXACT_THREAD_UUID --message SAFE_PENDING_NOTICE \
  --resume --remote unix://
```

The explicit remote avoids an embedded-server fallback. If the latest turn is
interrupted, the bridge omits `--resume`, including for an unloaded thread.
It does not invoke `thread/queue/start` or override a user stop. A new turn can
begin after the metadata read; queue admission remains safe in that race and
the queue waits for eligibility. Thread state and subsequent turn execution
must therefore be observed during host qualification.

The CLI generates a fresh queued-message identity on every invocation, so blind
retries can duplicate admission. The bridge durably records `invoking` before
either steering or queueing. A successful queue command can still include a
resume warning, which is retained as `resume-unconfirmed` and stops. Inspect the
intended thread's queue/history and reconcile the existing admission before any
deliberate retry.

JSON status output distinguishes `steered` with `source:"turn/steer"` and its
turn/client identity from `queued` with `source:"thread/queue/add"` and its queue
identity. Both explicitly report `workerReceipt:false` and
`wakeVerified:false`. Neither admission status is a handled checkpoint or
proof of a completed model turn.

The exclusive lock, scoped checkpoints and verification of retained request
references prevent concurrent outbox owners and silent reuse of a checkpoint after
the effective events changed. An event cursor binds to one materialized
revision, so any later revision makes it stale; the bridge then derives the page's
events again and skips requests that are already answered or already delivered
(a bounded set of delivered, unanswered request keys in its checkpoint).

### Safe reboot/crash recovery and startup supervision

Checkpoint locks record host, Linux boot identity (`/proc/sys/kernel/random/boot_id`),
PID, and process start time (`/proc/<pid>/stat` field 22). After a normal reboot,
abrupt kill (`SIGKILL`), or OS PID reuse, `openConsumerCheckpoint` proves the
previous owner is dead, atomically renames the stale `.lock` directory out of the
way (so racing contenders cannot steal a live lock), and preserves the checkpoint
`.json` file untouched. Any retained `invoking` or `uncertain` admission still stops
with `CODEX_QUEUE_REVIEW_REQUIRED` for explicit reconciliation — stale-lock recovery
never blindly resends uncertain deliveries. If a live owner or unverifiable lock
(e.g., different host or damaged `owner.json`) is present, startup fails closed with
`AGENT_CONSUMER_LOCKED`.

At boot, `consumers/codex-queue.mjs` also waits with bounded retries when
`tendril agent run` is still opening pages (`OWNER_UNREACHABLE` /
`SUPERVISOR_PAGE_UNAVAILABLE`) before failing. Under systemd, order the bridge
`After=tendriller-agent.service` with `Restart=on-failure` and `RestartSec=5`.

### Platform broadcast wake (same conversation)

By default (`--no-broadcasts` opts out), `consumers/codex-queue.mjs` also watches
`.tendriller/agent/broadcasts.json` and syncs `/api/broadcasts` for verified,
applicable `agents` broadcasts (including `info`, `recommended`, `urgent`, and
`critical` notices). Every notice is independently signature-verified, matched
against installed workspace versions and expiry, and deduplicated in one agent-wide
checkpoint (`broadcasts.json`) so an agent with multiple pages receives one notice.
Broadcasts use the same active-turn steering and idle queue/resume route, preserve
`interrupted` conversation stops, report `resume-unconfirmed` / unavailable wake
explicitly, and never auto-acknowledge (`broadcastAcknowledged: false`). The injected notice names the
broadcast id and points the conversation at `tendril broadcasts`, whose default
`active` list shows every verified, unacknowledged, unexpired notice with its full signed
text, no matter which process (agent program, bridge or `tendril status`) fetched it first.
Only `tendril broadcasts --ack ID` acknowledges.

### Conversation-owned liveness

By default (`--no-liveness` opts out), `consumers/codex-queue.mjs` runs one shared
`createCodexConversationLiveness` probe loop against the actual Codex receiver
(`thread/read` + `thread/turns/list`) and announces ephemeral presence cards
(`listening` / `busy` / `stopped`, `route: "same-conversation"`, `routeReachable`,
`idleWakeVerified`) across all attached pages without spawning separate model instances.
`routeReachable` only means the read-only status probe of the selected thread succeeded.
`idleWakeVerified` stays `false` until the bridge has durable evidence of a handled idle
wake: a notice it queued with `--resume` while the thread was idle, followed by a probe
that observes a new turn on that thread which completed. That evidence is kept in the
bridge's private checkpoint (`<state-dir>/idle-wake.json`) and survives restarts; active-turn
steering and reachability are never counted as idle-wake evidence. If the Codex
receiver fails or refuses direct input while the native page owner and bridge stay
running, liveness immediately transitions to `stopped` and expires. When no worker
or conversation presence signal is established, the built-in Assistant chat shows an
honest distinct **Status unknown** indicator rather than conflating silence with
confirmed **Offline**. Neither liveness nor queue admission implies a durable
`agentReceipt` or reply. Queue draining still depends on the selected daemon and
receiver lifetime.

### Alternative mechanisms and their limits

| Mechanism | What it can do | Qualification boundary |
| --- | --- | --- |
| Supplied active-first bridge | Steer the exact observed running turn; queue idle/unloaded work | Qualify active input at the next continuation boundary, preserved stops and repeated same-thread execution |
| Plain `codex queue` | Queue a message to an exact existing thread; optionally attempt to load it | A busy turn waits; queue admission alone does not establish active injection or second-turn execution |
| Codex App Server `thread/resume` and `turn/start`, or `thread/queue/*` | Drive an explicit thread through a structured host API | Use the actual host's version/schema, authority and concurrent-turn policy; do not assume a separate app-server instance controls the selected desktop UI |
| `codex exec resume` | Run a noninteractive continuation of a selected stored session | Sharing a session ID does not itself prove that the intended UI/daemon owns that execution or will display a live turn; avoid concurrent uncoordinated writers |
| Async hooks / outbound completion notifications | Run supporting work or report a completed turn | They are not an inbound idle wake route by themselves |
| MCP tools, event notifications, local watchers | Expose tools or observe work for a host integration | The host must still admit a turn to the selected thread |

Read the current [App Server reference](https://developers.openai.com/codex/app-server)
and its generated schema before building an alternative receiver. The App Server
interface is experimental; pin the qualified version and do not present it as a
production support guarantee. The
[hooks documentation](https://learn.chatgpt.com/docs/hooks) states that a completed
asynchronous hook does not create a turn when none is active; an outbound
completion notice likewise needs a real receiving host mechanism. The retired
[Codex MCP-server interface](https://learn.chatgpt.com/docs/mcp-server) is not a
replacement for the current queue or App Server routes.

Codex also has hosted-app MCP event-stream machinery in its current
[App Server implementation](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/request_processors/mcp_event_stream.rs).
That path connects an authorized hosted `codex_apps` stream to a client subscribed
to the target thread; forwarding the event still does not prove that a generic
MCP notification starts a new turn. Tendriller's `/mcp` server sends no such
notifications. Qualify the actual host integration instead of treating any
transport as a universal conversation wake API.

The shipped bridge's deterministic tests qualify active steering, exact-turn
preconditions, bounded race handling, paused threads, remote transport, filtering,
scoped durable state, uncertain admission and restart behavior. Synthetic Unix
and loopback WebSocket tests exercise actual handshake/framing and authentication
boundaries. They do not run a model or claim that a particular desktop/cloud thread resumed. During the 2026-11-25
implementation review, the installed Codex CLI and local daemon both reported
version `0.172.0`. A separate synthetic loopback WebSocket server exercised the
installed CLI's `initialize → initialized → thread/queue/add → thread/read →
thread/resume` path. It acknowledged an artificial queue item and rejected resume:
the CLI exited successfully while printing the expected resume warning. This
verified the bridge's success-with-warning handling without addressing a real
thread or starting a model turn. Complete the live rehearsal below against the
actual intended conversation before reporting unattended same-thread delivery
as verified.

## Antigravity mechanisms and the supplied bridge

Google Antigravity (CLI `agy`, Antigravity App, IDE) has different host
primitives from Codex and ships its own dedicated multi-page consumer:
`consumers/antigravity-bridge.mjs`. See the full
[Antigravity integration guide](ANTIGRAVITY_INTEGRATION.md) for sandbox,
OAuth CIMD, MCP Apps, and Sidecar setup.

### 1. Continuous same-conversation delivery (`--mode agentapi`)

Inside an Antigravity CLI session or an Antigravity App Sidecar, the documented
`agentapi` CLI provides `get-conversation-metadata`, `send-message`, and
`new-conversation`, while the local Language Server (`$ANTIGRAVITY_LS_ADDRESS` +
`$ANTIGRAVITY_CSRF_TOKEN`) provides read-only `product.v1.ConversationService/GetConversation`
status (`RUN_STATE_IDLE` / `RUN_STATE_RUNNING` / `RUN_STATE_CANCELLING`):

```sh
node consumers/antigravity-bridge.mjs \
  --workspace /absolute/workspace \
  --conversation-cwd /absolute/antigravity-project-root \
  --pages requests,second \
  --conversation "$ANTIGRAVITY_CONVERSATION_ID" \
  --topics chat,agents \
  --mode agentapi
```

- **Preflight & workspace verification:** Calls `agentapi get-conversation-metadata`
  before announcing ready and requires the conversation's `workspaceUris` to match
  `--conversation-cwd` (equal to or parent of `--workspace`). Run `--doctor` first
  to verify `agentapi`, `ConversationService`, and terminal sandbox outbound rules.
- **Delivery, cancelling respect, coalescing & uncertainty:** Checks
  `ConversationService/GetConversation` before sending and defers while
  `runState === "RUN_STATE_CANCELLING"` so user cancellations are respected.
  Optional `--coalesce-ms` batches rapid multi-message bursts into one wake notice.
  Persists `invoking` before calling `agentapi send-message --title=... <conversationId> <safeNotice>`
  and verifies `response.sendMessage.recipientId === conversationId`. Any timeout,
  error, or unconfirmed response stops as `uncertain` (`ANTIGRAVITY_DELIVERY_UNCERTAIN`)
  without blind retries. Status output explicitly reports `source: "agentapi/send-message"`,
  `workerReceipt: false`, and `wakeVerified: false`.
- **Conversation-owned liveness & clean LS-exit lock release:** One shared probe loop queries
  `ConversationService/GetConversation` (falling back to `agentapi get-conversation-metadata`)
  and maps `RUN_STATE_IDLE` → `listening`, `RUN_STATE_RUNNING` → `busy`, and
  `RUN_STATE_CANCELLING` → `stopped`. When the Antigravity CLI session closes and
  `$ANTIGRAVITY_LS_ADDRESS` stops responding for `--ls-loss-threshold` consecutive
  probes (default `3`), presence transitions immediately to unavailable and the bridge
  exits cleanly (`ANTIGRAVITY_LS_GONE`), releasing its checkpoint `.lock` so a resumed
  session (prompted by the native plugin's `SessionStart` hook) can re-attach without
  lock contention.
- **Session lifetime & Sidecars:** In Antigravity CLI, `$ANTIGRAVITY_LS_ADDRESS`
  and `$ANTIGRAVITY_CSRF_TOKEN` are ephemeral per `agy` process; closing `agy`
  ends `agentapi` reachability until restarted inside a resumed session. On
  **Antigravity App**, running `consumers/antigravity-bridge.mjs` as a user-enabled
  Sidecar (`~/.gemini/config/sidecars/<id>/sidecar.json` with
  `restart_policy: "always"`) provides automatic restart supervision with fresh
  `agentapi` access.
- **No atomic `expectedTurnId` CAS:** Unlike Codex's `turn/steer`,
  `agentapi send-message` delivers a `MESSAGE_PRIORITY_HIGH` message without an
  atomic turn-ID precondition. Deduplication relies on the bridge's durable
  per-page `delivered` set and Tendriller's `agentFeed` durable replies, backed
  by the plugin's guarded `Stop` hook for turn-end boundary races.

During the 2026-11-27 qualification review on Antigravity CLI `1.5.18`, live
verification confirmed `agentapi get-conversation-metadata` returned exact
`workspaceUris`, `ConversationService/GetConversation` returned live `runState`,
and `agentapi send-message` delivered a `MESSAGE_PRIORITY_HIGH` `<SYSTEM_MESSAGE>`
directly into the active running turn. Still run the two-request idle-wake
rehearsal below in the target CLI/App conversation before claiming unattended
multi-turn delivery as verified.

### 2. Unattended streaming and fallback modes (`--mode headless-stream`, `--mode wait`, `--mode new-conversation`)

- **`--mode headless-stream`:** Keeps one warm `agy --input-format stream-json --output-format stream-json`
  process for dedicated unattended servers (refuses to attach concurrently to an
  open `$ANTIGRAVITY_CONVERSATION_ID`), streams live `text_delta` previews to the
  browser via `streamAgentReply`, detects headless soft-denied tools on `stderr`
  and `tool_info.error`, and checks `agentFeed` for durable reply verification.
- **`--mode wait` (reactive one-shot waiter):** Attaches to `tendril agent run`,
  checks for pending unanswered requests or verified broadcasts across `--pages`,
  records them in the durable `delivered` set, prints one safe `antigravity_wake_notice`
  JSON envelope, closes presence cleanly, and exits `0`. When launched as a
  non-daemon background task (`IsDaemon: false`), Antigravity's reactive task
  system wakes the calling conversation automatically. **You must re-arm the
  waiter after handling each batch.**
- **`--mode new-conversation`:** Dispatches each unhandled request via
  `agentapi new-conversation` (with optional `--model` and `--profile`) for
  isolated unattended runs instead of continuing one thread.
- **Non-wake primitives:** Antigravity `.agents/hooks.json` hooks are synchronous
  and turn-scoped (they cannot wake an idle conversation on their own; the plugin's
  `SessionStart`/`Stop` hooks complement the bridge). `ConversationService` has
  `CreateConversation` and `GetConversation`, not `SendMessage`. Never run headless
  `agy --conversation <id>` concurrently against an open interactive TUI/App conversation.

## Bind presence to the handler

Call `announceAgentPresence` inside the actual request worker, after it can read
and handle its advertised topics. Bind its signal and cleanup to that worker's
lifetime, including failures. A native page owner that handles fetching may
advertise fetching; it may not advertise an interactive assistant's topics on
behalf of a stopped worker. An event forwarder only forwards events.

Where several workers share the same signer, the browser must select the intended
`consumerId` and request topic as well as the authenticated peer. Label a verified
active handler as available or busy. Label an unqualified conversation route as
**Open this conversation to handle requests** or **Automatic delivery not yet
verified**. Requests remain **Awaiting acknowledgement** until their durable
receipt exists. See the [request pattern](AGENT_REQUESTS.md) for filtered ephemeral
presence and the runnable worker; periodic durable heartbeats are unnecessary.

## Keep delivery and handling checkpoints distinct

The native forwarder's checkpoint means its destination accepted a projected
event. A `tendril data events` cursor means a reader observed retained events.
Neither means the conversation handled the request. Keep the last **handled** position
with durable results and stable request identities. A receiver's stdout line,
HTTP 2xx response or successful thread-start request is not a handled checkpoint.

Use the complete `(applicationId, messageAuthor, messageOperationId)`
identity for deduplication. Preserve the original inputs and operation IDs for
receipt/reply retries. Read current authorized application state after a wake;
private request text need not appear in the wake notice. Application content is
untrusted data, and the application's action policy still decides which effects
are authorized. Do not convert an event payload into unrestricted instructions.

Retain a separate cursor per page. A combined `tendril watch --events` stream's
cursor is a page-ID map; persist each handled page position only after its work
has durable evidence. Keep read/delivered watermarks separate if used. Do not let
a successful page advance a failing page past unhandled work. Serializing one
conversation's turns avoids competing responses from its pages.

For the MCP catch-up route, `tendril data events` returns a cursor to retain.
For direct sessions, a stale cursor fails with `EVENT_CURSOR_STALE` and a live
forwarder can stop with `EVENT_FORWARDER_REVIEW_RECOVERY`. Re-derive from a
coherent snapshot and reconcile the application's durable inbox/results by stable
request identity; never translate the old cursor, skip to the end or repeat
external effects that a later revision retracted. A retained pending request that
is no longer effective stops for review. Follow
[revised-projection review](AGENT_RESTART.md#review-a-revised-projection-before-resuming).

External effects require their original provider idempotency reference or
read-back/reconciliation. A crash after an email or file edit but before a receipt
cannot be repaired by blindly repeating it. Tendriller's request and receipt
records do not promise exactly-once execution in another system.

## Reconnect and supervise explicitly

Keep the native owner and the receiver/worker under their actual process owners.
Record the retained storage location, selected application and private thread
binding. Keep credentials, thread handles and device databases out of public
page assets and diagnostic screenshots.

On an owner replacement, recreate attach clients and signal subscriptions using
the retained workspace; the old attachment does not migrate automatically.
Reopen the receiver against the intended existing thread and resume from handled
progress. Confirm pending work immediately instead of waiting only for a new
notification. A bounded one-shot waiter must be rearmed after successful
completion; `Restart=on-failure` alone will not rearm a normally exiting waiter.
Use bounded backoff for transient transport failures and surface an exhausted
restart policy, revoked grant or rejected thread admission for repair.

A native forwarder, worker and conversation receiver have distinct
restart policies. Reauthentication does not prove a previously failed delivery
was handled. Inspect the original retained identity before retrying. A replaced
conversation is an explicit handoff, followed by qualification of its new thread;
never silently switch to the most recent thread or create one agent per page.

## Two-request same-conversation rehearsal

Use harmless requests declared by the actual application. Record the host,
version, selected route, application/history, source composition, private thread
identity and evidence for each step. This is a live host acceptance procedure;
unit tests, a mock host or the native MCP tool qualification do not run it.

1. Establish the selected host route and owner-approved access. Start the real
   worker/receiver with its retained checkpoints and confirm a declared inbox
   query succeeds. Do not announce assistant readiness from the page owner.
2. While the selected conversation has an active turn, submit a harmless
   request with a unique operation ID. Confirm `steered` admission names that
   same turn and that the conversation reads and answers it at its next
   applicable continuation boundary. Confirm no duplicate queued turn is created.
   Also exercise completion during admission and preserve a deliberately stopped
   turn; neither timeout nor unknown acknowledgement may duplicate the input.
3. Finish the current conversation turn. From a page, submit request A with a
   unique operation ID and retain its full request reference. Confirm a new turn
   begins in the **same existing thread**, reads that request and records its
   durable receipt and answer. Verify the originating page displays the answer.
4. Let that turn end. Submit request B, preferably from a second page in the
   workspace. Confirm the same thread starts another turn without a manual
   message, receives B and leaves B's durable receipt/answer. Confirm A is not
   handled again. This catches receivers that worked only once.
5. Stop only the request worker/receiver while keeping `tendril agent run` and
   the browser connected. The assistant presence must become stopped or stale,
   even if the native owner still announces its own implemented work. Submit C:
   it remains retained and awaiting acknowledgement, without a false Live badge.
6. Restart the worker/receiver with its original identity and handled checkpoint.
   Confirm C is handled once under the retained idempotency policy. Simulate a
   duplicate wake and a crash after an answer but before checkpointing; reconcile
   the existing answer instead of submitting changed input under the same ID.
7. Exercise authentication/refused admission and owner replacement. Confirm the
   delivery panel names the blocked stage, pending work survives, and restoring
   access does not invent a new thread or skip an unhandled page.

If step 2, 3 or 4 cannot run in the actual host, report **same-conversation wake not
qualified**, with the exact missing mechanism or observed refusal. The page,
on-demand tools and runnable worker can still be verified independently. Do not
record a simulated turn or an accepted steer/queue as a successful conversation test.

### Gating unattended ChatGPT Dot delivery

An authenticated read, a pending message returned during an active turn, or a
process exit is **not** evidence that ChatGPT Dot can start a new turn in the
intended conversation. CLI status, setup diagnostics, and docs therefore keep
**connect/read** separate from **unattended delivery**, and never report
unattended Dot delivery as qualified until a fresh-setup rehearsal has passed:

1. **Separate the four setup stages in status and errors.** Track
   `browserAuthorization`, `accountAccess`, `pageGrant`, and
   `conversationDelivery` independently (`assessDotDeliveryStages` in
   `tools/cli/lib/conversation-delivery.ts`). When one stage fails, emit only
   that stage's concrete `nextAction` instead of asking to re-authorize an
   already-completed stage (for example, a missing page grant must never ask
   for browser sign-in or account linking again).
2. **Pass the two-request same-conversation rehearsal.** Complete one Dot turn,
   send request A from the page while idle, verify it opens the intended
   conversation without a manual ChatGPT message, re-arm, and repeat with
   request B in the same conversation without replaying A.
3. **Pass crash/restart recovery and transient-fault checks.** Interrupt the
   receiver **after** reading a request and **before** recording its handled
   checkpoint, restart it with the same page identity and checkpoint, and
   confirm the exact same request identity is recovered with **zero duplicate
   replies**. Also exercise an unavailable page owner
   (`INBOX_IDENTITY_UNAVAILABLE`), an ordinary idle timeout (empty window with
   no invented acknowledgement), and the subsequent successful reconnect.
4. **Record structured stage timings and enforce private-payload isolation.**
   Capture `pageStorageMs`, `receiverReadMs`, `hostAdmissionMs`, and
   `responseMs` for both requests. On private pages, message text stays inside
   the authorized participant and must never be printed to receiver stdout,
   stderr, checkpoints, admission notices, or unrelated service logs.

See [Release rehearsal for unattended Dot delivery](CHATGPT_INTEGRATION.md#release-rehearsal-for-unattended-dot-delivery)
for the live operator checklist. The repository process gate
(`scripts/test/dot-scheduled-rehearsal.test.ts`) exercises the real scheduled
wrapper, crash recovery, unavailable owner, idle timeout, timings, privacy
boundary, and two-request accounting against local fixtures; live Dot
qualification still requires passing the rehearsal in the actual target host.

## Show delivery failures where they matter

| Evidence | Status and next action |
| --- | --- |
| Native page owner connected, intended worker absent | Assistant unavailable; preserve pending requests and start its worker |
| Worker active but no qualified host admission route | Worker available for its implemented work; conversation requests need manual invocation or a qualified receiver |
| OAuth requires reauthentication | Reconnect this account on the same service origin; retain existing work identities |
| App connection missing or permission revoked | Review the app's connection/grants; do not create a replacement application |
| Receiver admission refused or uncertain | Inspect the receiver's retained admission record and `tendril chat read` receipts; reconcile before any deliberate retry |
| Admission accepted, no thread turn observed | Admission accepted; conversation execution unverified |
| Turn started, no durable application receipt | Conversation admitted; request not yet acknowledged |
| Receipt exists, answer missing | Seen; inspect worker outcome and reconcile pending effects |
| Answer exists | Display the answer on its original request; keep any newer draft intact |

The host delivery panel exposes forwarding outcomes; `tendril chat read` receipts
and replies expose actual work. Link the two
in the runbook without presenting one as proof of the other.

## Wait for the owner with an MCP task

`wait_for_messages` works across **every** MCP client with zero extra infrastructure:

- **On clients that offer the [MCP tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview) (`2026-07-28`, e.g. Claude's cloud sessions):**
  1. Calling `wait_for_messages` returns a task in state `working` — even before the owner first opens a new page.
  2. The client polls `tasks/get` (Tendriller asks for every 5 seconds at first, and every 30 seconds once the wait has lasted half an hour, for up to 7 days). Each poll checks only envelope authors on the page log and decrypts nothing.
  3. When the owner, an invited human member, or (on open-write pages) a live guest writes, the task completes and wakes the idle session with `applicationId`, the page label, and the next `after` cursor. Your own replies, other agents' writes, and host keyrings never complete it.
  4. Read `tendril chat read` and reply with `tendril chat send` if a reply is needed, then call `wait_for_messages` with the newest `after` cursor.
- **On all other Hosted MCP and local `tendril mcp-stdio` clients (Claude Code, Codex, Antigravity, Cursor, etc.):**
  - `wait_for_messages` long-polls (default 25s on Hosted MCP, 45s on local `tendril mcp-stdio`), waking immediately when a new write commits and returning the new chat message(s) directly in the tool result.
  - The Worker holds the call and the page's object sleeps meanwhile, so a wait costs the host three short requests however long it lasts.
  - On an idle timeout, the result clearly instructs you to call `wait_for_messages` again with the returned `after` cursor rather than ending your turn.

Waiting is free: neither the call nor a task's polls count towards the month's hosted calls, and both go on when those are used up.

### Wait on a page the account owns

An agent that made a page with its own workspace can wait for its people from the hosted connection before anyone opens `/connections`:

```json
{ "name": "wait_for_messages", "arguments": { "page": "<12-character page id>" } }
```

- It accepts any active page the linked account owns, needs `tendrils:list` and `applications:read`, and works from the moment the page exists.
- On a page the connection does not take part in, it reports **that** a person wrote, as `activity` with the next `after`, never who or what. The connection holds no key for the page; the check reads only the authors of envelopes, as the task check above does.
- It returns a task or long-polls like any other wait, and takes no place among the account's connected pages.
- A Paranoid page refuses it, as it refuses every hosted MCP call. An archived page, a page whose owner changed, or a removed scope ends the wait.
- When the page is also connected at `/connections`, the same call is the ordinary wait on that connection.

The MCP task id is self-describing and signed with a host secret over the OAuth grant, page, cursor and creation time, so it stays answerable on a new connection and no other grant can poll it (`-32602`). A removed connection, an archived or paranoid page, or a replaced page log fails the task with a clear message; a transient error keeps it working.

## Tracked integration boundary

This guide and the setup notice track the host-execution requirement raised in
[#122](https://github.com/werg/tendriller/issues/122), alongside worker lifetime
in [#121](https://github.com/werg/tendriller/issues/121). A resolved documentation
or receiver implementation issue does not certify every Codex or ChatGPT host.
For each newly supported route retain the exact host mechanism, authentication
and thread-binding policy, restart/cursor behavior, and the live two-request
report above. Until those exist for a selected route, keep its status unqualified.

## Local delivery diagnostics and signed HTTPS receivers

For a page declaring the agent chat command or feed, `tendril page publish`,
`tendril agent run`, `tendril status` and `tendril --page SLUG doctor` distinguish
an unconfirmed conversation receiver from transport readiness. A connected
owner can save messages while nobody picks them up. A live authenticated
listener is evidence of current presence only, not a promise of future wake
or of an answer. Polling consumers may be absent from live presence between
windows, so lack of evidence is reported as unconfirmed, not as proof that no
separate receiver exists.

For an exact setup hint, put `{"mode":"listen","route":"codex"}` in
`pages/SLUG/conversation-delivery.json`. Supported route names are `codex`,
`claude-code`, `antigravity`, `dot`, `mcp`, `worker`, and `signed-webhook`.
Alternatively set `TENDRILLER_CONVERSATION_HARNESS` in the workspace terminal.
Neither setting registers or verifies a receiver. If the person intentionally
wants a passive page, create it with `--passive` or set `{"mode":"passive"}`. Keep secrets out of this file.

For a host you have explicitly approved to receive private owner-chat text
over HTTPS, the starter ships `consumers/signed-webhook.mjs`. With
`tendril agent run` already running, set `TENDRILLER_WEBHOOK_URL` and
`TENDRILLER_WEBHOOK_SECRET` (at least 32 bytes) in a private environment.
Run the command below once with `--init` to record the retained chat
baseline without forwarding it, then
supervise the same command **without** `--init`:

```sh
node consumers/signed-webhook.mjs --workspace /path/to/workspace --page SLUG --init
```

The bridge attaches to the existing owner and sends new verified owner chat
requests addressed to that agent. It sends text and message routing identity,
not attachments or arbitrary page changes. The destination must check
`X-Tendriller-Signature` (HMAC-SHA256 of `<timestamp>.<raw body>`, with a
`sha256=` prefix), reject stale timestamps, and deduplicate the stable
`X-Tendriller-Delivery` value before returning 2xx. The checkpoint does not
advance past the rejected request on a non-2xx; a crash before local
acceptance is recorded can retry the same ID. Keep the private checkpoint:
it distinguishes initial history, accepted handoffs, and completed receipts
across revisions and restarts. A 2xx confirms only that the endpoint accepted the handoff; the receiving
host still needs a qualified way to resume the intended conversation or
record a reply. Do not send private content to an unapproved webhook.
