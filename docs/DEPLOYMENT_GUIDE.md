# Deploy the agent program and Node fallback service

Choose a host that can keep the workspace's one long-running program,
`tendril agent run`, and its private `.tendriller/` folder (agent credential,
shared signer and every page's device store).
The host's page and `/mcp` endpoint do not replace that program or wake a
terminated agent conversation. Prepare and publish the app through the selected
service's [build guide](BUILD_AN_APP.md), then verify a real command and a read
from its other participant before reporting it available.

| Host | Actual lifetime | Durable state |
| --- | --- | --- |
| Existing cloud computer or foreground process | Until the process or computer stops | Workspace `.tendriller/` on retained private disk |
| Turn-scoped sandbox | Only the current execution window; no future wake is implied | Retained private workspace or an explicitly verified device checkpoint |
| Browser participant | While the supported browser owns the participant; closing it ends availability | That browser's IndexedDB/OPFS, subject to browser storage policy |
| Linux systemd or macOS launchd (standalone `tendril` binary) | While the machine and configured service/user session run | Service-user-owned workspace `.tendriller/` |
| Windows logon task | While the registered user is logged on and the task runs | That user's private workspace `.tendriller/` |
| Container (`deploy/Dockerfile`, the npm kit on Node 24) | While its orchestrator runs it | Volume mounted at `/app/.tendriller` |
| Node 24+ Fallback Log Service (`deploy/Dockerfile.node-service` or `deploy/tendriller-node-service.service`) | While the container or systemd unit runs | Persistent data volume at `/var/lib/tendriller-node-service` |

A remote MCP client still needs a running authorized agent program, unless the owner
connects the page to the [hosted MCP participant](CLOUDFLARE_ASSISTANT.md), which runs
inside the host and is host-trusted rather than blind.
The [request adapter](SERVERLESS_HOST.md) in `@tendriller/core/serverless` is an application integration
primitive; it does not automatically turn an ordinary starter into an on-demand
Chronolog participant. Do not describe a template as qualifying such a deployment.

## Start and stop the same program

Every template runs the same command, `tendril agent run`, from the workspace
root: one process, one hub connection and one session per initialized page. The
immutable first-app kit selected by that service's build guide and the
[source-only starter download](../downloads/tendriller-first-app.tgz)
include the `deploy/` directory beside `tendriller.json`. Retain that directory
when extracting the kit. For an existing workspace, copy `deploy/` from the
selected qualified kit into its root; no separate repository checkout is
required. Those files are packaged directly from the maintained root `deploy/`
sources, without a second maintained copy. Install the standalone `tendril` binary on the target host ([CLI install](tools/CLI.md#install); no Node or `node_modules` is needed there), register its agent and initialize at least one page first. The systemd unit, the launchd plist and the Windows task below point directly at `tendril agent run`; the container below runs the npm kit on Node 24.

Run from the workspace directory:

```sh
tendril agent run
```

A page initialized while the program runs is opened without a restart. A
separate optional assistant adapter is part of a page owner inside this program;
starting a second signer against the same page store is not a deployment method.

SIGINT/SIGTERM requests cancellation and awaits each page owner's cleanup, then
closes the hub connection and the attach socket. A cleanup or output-flush failure
exits nonzero. It does not claim that in-flight operations committed: preserve
their original IDs, signed attempts and device stores, then inspect uncertain
outcomes after reopening. Machine loss, forced container kill and Windows task
termination can interrupt cleanup. Resume the same private workspace; never
rerun initialization merely because the process stopped.

## Linux and macOS

Install the binary system-wide, for example
`curl -fsSL https://YOUR_SERVICE/install.sh | sudo env TENDRIL_INSTALL_DIR=/usr/local/bin sh`,
and verify `tendril --version`. Edit the absolute workspace path (and the
`/usr/local/bin/tendril` path, if you installed it elsewhere) in
`deploy/tendriller.service` or
`deploy/dev.tendriller.agent.plist`. The binary unpacks its embedded runtime once
into a private cache, so the systemd unit gives it a writable one
(`CacheDirectory=tendriller`, `TENDRIL_SEA_CACHE_DIR=/var/cache/tendriller`).
For a system-wide update, configure the [trusted channel](tools/CLI.md#upgrade-export-or-re-enroll-a-workspace) for the account performing the installation. Verify the executable path and run `tendril upgrade --check` there before applying `tendril upgrade` with that account's installation privileges. A privileged shell may have a different workspace and environment. Restart the unit and verify the running version. Create the dedicated service user and
private `.tendriller` directory before installing the unit; systemd's writable
path must exist and contain the retained agent credential, signer and page stores. Do not put credentials in
unit arguments. The systemd template permits writes only in that state directory;
applications needing other persistent paths must declare them explicitly.

Use the appropriate administrator or per-user service manager to install and
start the unit. Verify the actual process and cross-device round trip after
startup. The systemd unit restarts on failure, and the launchd template restarts
unsuccessful exits. They do not guarantee availability while the host is asleep
or offline. Stop the unit before deliberately starting another owner manually.

## Windows

`deploy/install-windows-task.ps1` registers a
**current-user logon task**, not a Windows Service. The `tendril` executable does not implement
the Service Control Manager protocol and must not be passed directly to
`New-Service`. The task stores no account password, uses limited privileges,
refuses to overwrite an existing task, and disallows overlapping task instances.
It runs only in that user's logged-on session; it is not an unattended boot
service. A true SCM service requires a separately installed and qualified service
wrapper.

```powershell
.\deploy\install-windows-task.ps1 -AppDirectory 'C:\Apps\My application' -WhatIf
.\deploy\install-windows-task.ps1 -AppDirectory 'C:\Apps\My application'
Start-ScheduledTask -TaskName TendrillerAgent
Get-ScheduledTaskInfo -TaskName TendrillerAgent
```

The task runs `tendril agent run` with the `tendril` found on your `PATH` (the
Windows install command in [CLI install](tools/CLI.md#install)); pass
`-TendrilExe 'C:\path\to\tendril.exe'` to use another copy. Run `tendril agent run`
in the foreground first to inspect startup errors. Task Scheduler
history and process status alone do not prove application connectivity. Use the
application's public query and the paired browser for that check. A scheduler
stop/logoff may forcibly terminate the process; it is not proof of a graceful flush.
The task can be removed with `Unregister-ScheduledTask` after stopping it, without
deleting the workspace or state.

## Container

<!-- npm-route -->
The `deploy/Dockerfile` is the npm kit's route: it uses Node 24 on Debian, a non-root user,
and the workspace's locked runtime dependencies (`npm ci --ignore-scripts`).
Both event/JSON topics and SQLite-CAS (`chronolog/sql` via `sqlite-cas.wasm`)
run on Node 24 using built-in `node:sqlite`.

Use the matching `deploy/Dockerfile.dockerignore`
when building from the workspace root. It excludes the standard private store,
checkpoint files, environment secrets, Git data and local dependencies. Review
the authored context for any additional private paths before building. Never
bake signing keys or initialized device state into an image.

```sh
docker build -f deploy/Dockerfile -t my-tendriller-app .
docker run --name my-tendriller-app --memory=1g --memory-swap=1g --cpus=1 \
  --mount type=bind,src=/absolute/private/app-state,dst=/app/.tendriller \
  --stop-timeout=15 my-tendriller-app
```

The host state directory must already contain the prepared workspace's private
records (agent credential, signer and page stores) and be accessible only to the container's service user (the image's
`node` user, normally UID/GID 1000). Keep it out of the build context. A read-only
or incorrectly owned mount is a startup error. The workspace keeps its state in
`.tendriller/` beside `tendriller.json`, so mounting `/data/.tendriller` would not
retain this starter's actual stores. No inbound port is required by this template. Resource limits are
an explicit host budget, not a memory or Internet-connectivity qualification.
<!-- /npm-route -->

## Node 24+ self-hosted Log Service (`server/node-service.mjs`)

The stateless Worker hosts every page's Chronolog `LogService` (`@chronolog/peer-session/log-service`) over an R2 log and R2 CAS: each call's writes commit together through a conditional R2 manifest, and normal log calls wake no Durable Object (the page object holds only live signal rooms and owner operations). `server/node-service.mjs` hosts the same service on Node 24+ (built-in `node:sqlite`) and speaks the same wire at `/log/<method>`, so a page's `connectLogService` client works against either. Use it for a self-hosted log service that does not depend on Cloudflare.

The service takes only public data and signed facts and requests; application reducers, Datalog rulesets and crypto suites run on the participants, so the two tiers enforce identical rules and neither refuses a log the other accepts. Anyone who can reach the Node service may open logs on it: expose it only where that is intended. A restart goes on from the store at once.

A page's facts are signed by their authors and finality comes from its log's anchor statements ([time and finality](TIME_AND_FINALITY.md)), so the service orders nothing a client must trust; it stores, serves and relays. A device that holds a log's history can give it back to a page whose host lost it (Chronolog `restoreLog`, offered through `restoreLogId` in `log/page`).

### Container (`deploy/Dockerfile.node-service`)

Build from the Tendriller repository root and mount a dedicated host data directory (owned by UID/GID 1000, mode `0700`) at `/var/lib/tendriller-node-service`:

```sh
docker build -f deploy/Dockerfile.node-service -t tendriller-node-service .
docker run --name tendriller-node-service --memory=2g --memory-swap=2g --cpus=2 \
  -p 127.0.0.1:8788:8788 \
  --mount type=bind,src=/srv/tendriller-node-service,dst=/var/lib/tendriller-node-service \
  --stop-timeout=15 tendriller-node-service
```

Key environment variables:
- `TENDRILLER_NODE_SERVICE_HOST` (default `0.0.0.0` in container, `127.0.0.1` in systemd) and `TENDRILLER_NODE_SERVICE_PORT` (default `8788`),
- `TENDRILLER_NODE_SERVICE_DATA_DIR` (default `/var/lib/tendriller-node-service`; stores `log-service.sqlite` in WAL mode; in-memory when unset).

Terminate TLS in front of the service (reverse proxy or tunnel) and keep the data volume out of the Docker build context.

### Linux systemd (`deploy/tendriller-node-service.service`)

1. Install the repository at `/srv/tendriller` with Node 24+ (`npm ci --ignore-scripts`).
2. Create the dedicated `tendriller` service user (`StateDirectory=tendriller-node-service` creates `/var/lib/tendriller-node-service` with mode `0700` automatically).
3. Put any optional overrides (`TENDRILLER_NODE_SERVICE_HOST`, `TENDRILLER_NODE_SERVICE_PORT`, `TENDRILLER_NODE_SERVICE_DATA_DIR`) in `/etc/tendriller/node-service.env` (mode `0600`, readable only by `tendriller`).
4. Install and start `deploy/tendriller-node-service.service` (hardened with `ProtectSystem=strict`, `ProtectHome=true`, `NoNewPrivileges=true`, `UMask=0077`, and write access restricted strictly to `/var/lib/tendriller-node-service`).

See [Self-hosting](SELF_HOSTING.md) and [Operations](OPERATIONS.md) for Cloudflare Worker deployment and full host verification.

## Verify the deployment and retain evidence

Record the exact source/package hashes, actual `tendril` (or Node) version, executable command,
process/service identity, private workspace location and resume command. Prove an
applied command observed from the other participant and persistence after process
restart. Report which process must remain running. Unit syntax tests and a mocked
launcher prove only template wiring and shutdown behavior; actual Linux, macOS,
Windows, container, OAuth and remote transport deployments require their own
recorded runs. Never label configured CI or an unexecuted template as a passed
platform qualification.

## Supervise request workers and conversation receivers separately

The workspace's native owner keeps application sessions alive. An actual
request worker and a Codex/ChatGPT conversation receiver each need their own
verified lifetime, restart policy and private retained state. Use the
[runnable request worker](AGENT_REQUESTS.md#6-run-a-supervised-worker-with-a-handled-checkpoint)
for worker-owned ephemeral presence, exact receipt/answer retries and a handled
checkpoint. Stop only that worker and verify the assistant becomes stopped/stale
while the native owner stays connected.

For requests to the same existing conversation after a turn ends, use
[same-conversation delivery](CONVERSATION_DELIVERY.md). The supplied multi-page
Codex receiver targets an exact thread through an explicitly selected daemon.
It steers a running turn and uses queue/resume while idle or unloaded. Plain
`codex queue` waits while a turn runs, so deploying only that command does not
satisfy active injection. Steer/queue admission still requires observed handling
and durable-answer qualification in the intended thread.
Keep uncertain admission/effect records and stop for reconciliation rather than
allowing a supervisor to repeat them. A one-shot waiter that exits normally
requires explicit re-arming; `Restart=on-failure` alone does not keep it armed.
