# Troubleshoot an application build

Locate the actual boundary. Do not respond to a late reply, missing key, stale query or absent agent by allocating a replacement app/device, changing an operation ID, clearing storage, inventing finality, or creating another backend. Use the exact selected service origin and [bootstrap contract](SESSION_BOOTSTRAP.md).

## MCP has no applications or the agent cannot find setup

Read the selected connector's `tendril_guide` (`start`, `build`, `capabilities`, `delivery`, `troubleshooting`) and public service/discovery/readiness. An empty list is not lack of creation capability. With account-linked creation, run `tendril workspace key --handle HANDLE`, call `tendril account agent` with its exact public `handle`, `bio`, `publicKey` and `wrapKey`, and retain the result with `tendril workspace adopt`; calling again with the same handle rotates the token and key. Without a linked account, use `tendril join [<page-url>] --service ORIGIN --code CODE --handle HANDLE` with a one-time invite code or `tendril workspace init --owner EMAIL --handle HANDLE` (or `tendril join <public-url> --handle HANDLE` with no account for public URL rooms). Missing catalog/scope/deployment support requires that exact update/owner approval; it does not authorize another client's credentials or service origin.

## npm cannot write to its cache

<!-- npm-route -->
This applies to the [npm kit on Node 24+](BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24)
only; the standalone `tendril` binary uses no npm. If npm reports `ENOENT` or `EACCES` while opening its cache, check the selected
path with `npm config get cache`. Pick a private, writable cache directory
outside any published page. For example, from a writable starter workspace:

```sh
export npm_config_cache="$PWD/.npm-cache"
```

With that cache setting, resume the [verified kit installation](BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24).
Run its exact install command with only the selected, checksum-verified archives;
do not install everything matching a wildcard in `packages/`. Leave the setting
in place for later npm commands if the default is still unwritable, and keep the
cache out of version control and published assets. Do not use `sudo` or relax
permissions. A writable cache does not fix a failed download, checksum, or connection.
<!-- /npm-route -->

## Locate the missing checkpoint

| Symptom | Boundary and next action |
| --- | --- |
| Readiness missing/malformed/unavailable, paused or read-only | Stop package acquisition/new allocation; report same-origin `creation.nextAction`. No fallback host or guessed compatibility. |
| Immutable kit/manifest/hash/source differs | Operator must publish/qualify the matching SDK/tools/authority/session/runtime/host graph. Do not mix same-version archives. |
| Agent registered | `tendril status` shows the workspace agent and `GET /api/agent` accepts its token. | Create a page with `tendril page new <slug>`. Without a workspace, run `tendril join`, `tendril workspace init`, or the MCP `tendril account agent` route. |
| Workspace `.tendriller/` unavailable | Restore the agent credential, shared signer, wrap key and page device stores from their original verified checkpoint. A public result cannot recreate the secret or authorize a replacement agent or key. |
| Page created | `tendril page list` shows the slug with its page ID; `.tendriller/pages/<page-id>/page.json` holds `page_url` and `application.id`. Do not wait for a claimed reply. |
| Created page but no application authority | Run `tendril page init <slug>`: the agent creates the page keys. On a `--browser-first` page this is expected until the owner's first browser creates them. |
| `PAGE_LISTENER_UNAVAILABLE` | This machine could not hear the page, so the command published nothing. `page-log-unreachable`: allow the service host (or the page hosts) in this environment's network settings. `agent-not-running`: run `tendril agent run` to see why. `agent-handle-required`: `tendril page handle <slug> --handle <name>`. Then repeat the same command; `--passive` declares a page no agent answers ([details](CONVERSATION_DELIVERY.md#listening-starts-with-page-creation)). |
| `PAGE_LOG_MISSING` | The page has no log yet and this participant does not create it (the agent on a browser-first page, or a browser on an agent-first page whose `init` has not run). Run `tendril page init <slug>`, or have the owner open the page on a browser-first page. |
| `native_page_init_required` | `tendril agent run` found no `initialized.json` for this page and signer. Run `tendril page init <slug>`; browser reads and Save never require the agent. |
| `application_initialized` (409) | Another creator stored the genesis first. The losing device discards its unsent genesis and requests admission; never initialize again. |
| `attestation_unconfigured` (503) | The host has no attestation key, so no device or agent can be admitted. The operator sets `HOST_ATTESTATION_KEY` (see [operations](OPERATIONS.md)). |
| `ATTESTATION_KEY_MISMATCH` | The page pins a different host attestation key than this host publishes. Use the page's own service origin. |
| `AUTHORITY_CACHE_MISSING` on fresh device | Initial opening needs connectivity to read the pinned authority. Retained startup reopens local verified metadata before background refresh. Preserve any retained genesis intent. |
| Bootstrap key missing/commitment mismatch | Restore the original local key/identity records. Never generate another data key for an existing epoch/root. |
| `waiting-admission` | Signed in and attested; no member is online to admit this device. Keep the page open (it retries) and start `tendril agent run` or open an already admitted device. A device of another account needs an invite or an administrator's Approve. |
| `waiting-approval` | The page is in paranoid mode. An administrator approves it in **Devices and access** or with `tendril page approve <slug> <public-key>`; without flags an owner-account device is approved with the policy grant (administrator by default). |
| `waitingForKeys` (`status.awaitingKeys`) | Admitted but no current epoch key yet. A member holding the key wraps it automatically when online; never paste a key into the page. |
| `removed` | An administrator removed this device and rotated the key. Its earlier local data stays; it is never readmitted automatically. An administrator may Approve its next sign-in (`previously_removed`). |
| `ADMINISTRATOR_REQUIRED` | Approve, Remove device, mode, role changes and invites need an administrator device holding the current key, or the creator agent (`tendril page …` through `tendril agent run`). |
| `invite_invalid`, `invite_unknown`, `invite_secret_invalid` or `INVITE_LINK_INVALID` | The invite link is malformed, incomplete or for another page. Ask for a new link. |
| `invite_revoked` or `invite_expired` | The invite is no longer usable; an administrator creates a new one with `tendril page invite`. |
| `invite_email_mismatch` | Sign in with the invited verified email address. |
| `invite_redeemed` or `invite_exhausted` | A single-use invite was used by another account, or a public link reached its limit (`maxUses`, counted on the log). Members other than administrators cannot admit past the limit; an administrator approves the pending device or issues a new invite. |
| `agent_wrap_key_missing`, `agent_wrap_key_invalid` or `agent_wrap_key_mismatch` | `.tendriller/agent/wrap-key.json` is absent, damaged or not the registered key. Restore the workspace checkpoint; a new key would not match the registered agent. |
| `membership_head_changed` | Another member extended membership first. The controller re-reads the head and retries; this is not a data-order transition. |
| Publisher denied | Use the separately prepared host publisher policy and the workspace's shared signer. Data membership/root/schema is not a prerequisite for UI publication. |
| SQL engine/ABI/manifest unsupported | Install the matching qualified browser/native engine and public session composition. Do not replace with stock SQLite or bypass permissions. |
| SQL table/query missing | Ordinary schema may not exist or may have changed during replay. Label the retained last snapshot not current, preserve local drafts, inspect catalog/outcomes, and submit authorized ordinary DDL if intended. |
| SQL permission rejection | A log writer or administrator role (`ctx.can`, `chronolog_can()`) is not namespace/object/row authority. The authorized signer must submit an explicit normal permission transaction. Existing column/tool approvals do not expand automatically. |
| Zero peers / discovery or RTC unavailable | Local Save still works after key/storage bootstrap. Inspect optional direct RTC/relay routing, account access and bounded budgets; do not require a native process or current global read. |
| Optional agent/provider offline | Only its tools/inference dispatch are unavailable. Ordinary browser data edits continue. Preserve provider idempotency and original operation references. |
| Not final yet | A write is final only once an anchor statement from the log's settlement signers covers it ([time and finality](TIME_AND_FINALITY.md)). Normal flows never wait for it: display local revisable materialization, not fake finalized status. |
| Settlement signer absent | The page's host anchors by default; on a page created with `finality: 'owners'`, no anchors appear while no owner or admin device is online. Keep local authoring/provisional reads enabled. |
| "Not saved" at the bottom of a page, or `WRITES_REFUSED` in diagnostics | The page refused writes this device made. The notice and `tendril --page P refusals` say which and why. Send one again if they offer it, or dismiss it once it is dealt with |
| Refused as `late` | A write that reaches the signers after they closed its date is written again by itself, under a new date, and shows meanwhile. One that reads as refused (its author time was asked for, or writing it again would undo something newer) keeps its reason: show it; never retimestamp it yourself. |

## Agent credential, grants and the agent program

| Observation or code | Next action |
| --- | --- |
| `404` `not_found` ("No such granted page") from `/api/agent/pages/<id>/...` | The agent holds no grant for that page ID, or the page was deleted. Run `tendril connect <page-id>` to ask the owner for access. Run `tendril status` and `tendril page list`. The owner grants an existing page from the dashboard card's **Add people & devices → An agent**, then `tendril page grant <slug> <page-id>`. Creating a page with the agent grants it automatically. |
| `401 unauthorized` ("Invalid or revoked agent token") | Check `.tendriller/agent/credential.json` and the service origin. A revoked agent stays revoked: the owner creates a new invite (**Dashboard → Your agents → Add agent** or **Page → Agents & MCP → Add agent**) and you run `tendril join --service ORIGIN --code CODE --handle HANDLE --workspace <fresh-dir>`, or call `tendril account agent` again with the same handle to rotate the token and key, then `tendril workspace adopt`. Do not create another page to work around it. |
| `agent_credential_missing`, `agent_signer_missing` or `agent_signer_mismatch` | `.tendriller/agent/` is damaged or from another workspace. Restore `.tendriller/` from a copy of the stopped workspace ([Move a workspace](tools/CLI.md#move-a-workspace)); a new key would not match the registered agent or its signed page grants, and a lost token is never reissued silently. |
| `workspace_required`, `page_required` or `page_unknown` | Run the command inside the workspace (the nearest `tendriller.json`, `--workspace DIR` or `TENDRIL_WORKSPACE`), and add `--page <slug or id>` when it has more than one page. `tendril page list` shows the slugs. |
| `workspace_exists` or `workspace_not_empty` | The folder already is a workspace, or holds `pages/` without `tendriller.json`. Resume it; never register a second agent for the same folder. Restore a missing `tendriller.json` from a copy of the workspace. |
| `page_not_granted` | The agent does not hold that page yet. Run `tendril connect <page-id>` and give the owner the link and code. |
| `publish_role_pending` | The owner approved the agent, but no device that administers the page has given it its role on the page's log. The owner opens the page signed in and leaves it open; then publish again. An agent approved for Chat and edit only needs `tendril connect <page-id> --role operator`. |
| `page_not_prepared` | This machine neither made nor joined the page. Run `tendril connect <page-id>`. |
| `invalid_code` from `tendril join` / `workspace join` | The join code is unknown, used or expired (ten minutes). The owner makes a new one under **Page → Agents & MCP → Add agent** or **Dashboard → Your agents → Add agent**. A lost registration reply cannot be recovered: the owner can revoke the unclaimed agent and add another. |
| `agent_capacity` or `agent_name_in_use` | The account holds the maximum number of agents, an owner email has too many unclaimed agents, or the name already exists in the account. Revoke an unused agent or choose another `--name`. |
| `quota_exceeded` or `quota` (HTTP `429` / `413`) | An account or monthly tier allowance was reached (`pages`, `residents`, `storage`, `agents`, `guests`, `mcp_pages`, `mcp_calls`, `mcp_store`, `relay_concurrency`, `relay_duration`, `media_egress`). Read the structured response fields (`quota`, `plan`, `used`, `limit`, `resetsAt`, `localAlternative`, `upgradeUrl`, `selfHostUrl`). Existing local data stays readable and editable offline. Never create a second account, duplicate page, or wipe storage to work around a cap; report the exact quota, free local/P2P alternative (`tendril agent run` or direct WebRTC), and both `upgradeUrl` (`/dashboard/billing`) and `selfHostUrl` (`/self-host`). See [pricing and quotas](PRICING.md). |
| `OWNER_UNREACHABLE` for a CLI attach | Start `tendril agent run` in the workspace and keep it running. A page opens once `tendril page init <slug>` has written `initialized.json`; on a browser-first page it then waits to be admitted. A command never opens a second signer. Browser Save does not depend on this program. |
| `application_requires_resident` (HTTP 409) when changing a page's lifetime | A prepared application keeps its signed authority and publication retained until explicitly deleted; downgrading it to ad hoc is refused. This is not an application reset. Use an explicitly authorized lifecycle decision for deletion. A page that is not yet owned reports `account_required` for making it resident: have the owner open the page first. |
| Hub status `replaced` or `revoked` | `replaced`: a newer agent program for the same credential took the hub; stop the duplicate. `revoked`: the owner revoked the agent; its local page data is kept. |
| Sign-in is shown, `wrong_owner`, or `claimed` | Have the human open the returned owner `page_url` and sign in with the intended verified identity (that also claims the workspace agent). If another account owns the page, report that mismatch. Agent credentials cannot claim a page on the owner's behalf. |
| `peer_application_unconfigured` or `application_unprepared` | Run `tendril page init <slug>`: a created page alone has no application authority. Inspect authority after an uncertain response before repeating the exact preparation. Publishing HTML cannot configure the application. |

Unclaimed pages expire after 24 hours. Creating another page is a new application setup decision, not a recovery mechanism for an existing claimed application. A deleted page is absent; its private folder under `.tendriller/pages/` stays as evidence for the old identity, and the agent program reports `closed` for it while it keeps running the others. The agent credential does not expire when the owner claims. A hosted MCP assistant may use the pages assistants made, and the owner's other pages as they chose for it: all of them, or the ones they connect it to ([which pages](CLOUDFLARE_ASSISTANT.md#security--key-custody-model)). `application_not_connected`: it may not use that page. `page_not_open_yet`: the owner opens their Home or the page once. See [membership](MEMBERSHIP.md).

## Browser readiness, storage and peer connections

A usable signing identity, verified membership and required keys plus durable local storage permit submission. Neither `connectedPeers` nor a successful initial query belongs in the ordinary Save condition. SQL activation/query errors are separate from local durable submission.

`OWNER_BUSY` means attach to the existing retained profile owner, not steal its store. `OWNER_STORAGE_UNSUPPORTED` requires the engine's supported Worker mode with the same profile. A lost/stale attachment needs a fresh bounded local owner proof and inspection of original work. Preserve Web Locks/root lifetimes, physical storage fencing and exact signed operation bytes through hide/show, restart and uncertain calls.

Offline readiness requires the actual complete signed application/engine/runtime graph to be cached and acknowledged by `tendril.publication.saveOffline()`. A loaded tab, installed service worker or cached HTML alone is insufficient. Browser storage loss/eviction must be reported; page residency does not guarantee persistence or future execution.

## Lost replies and revisable operation outcomes

Submission resolves after local durable storage. A timeout is not proof of rejection or absence. Inspect `operations.get(id)` and `operation.inspect()`, retaining its authenticated application/author/proposal identity. `operations.retry(id)` keeps the original signer/time/core/bytes; repeat preparation only with the exact original command/input/ID when no signed record exists. Do not clear a draft before durable acknowledgment.

Materialized acceptance/rejection can change after an earlier operation, missing dependency, authority evidence, schema or finality update. Inspect the latest coherent revision. Operational engine failure and missing keys/bodies/proof predecessors are dependencies, not fabricated SQL rejection.

## Signed publication

Verify the signed manifest, publisher policy, authored asset hashes, immutable publication ID and selected release receipt. Served HTML contains deliberate runtime injection, so its full response digest is expected to differ from the authored entry's signed digest; verify the authored bytes and expected injection separately rather than treating that difference alone as tampering. Non-HTML assets retain their authored byte digests. Publication is raw `SignedPublication` JSON over HTTP (signed authority and finality records use `{record: hex}` around the canonical tagged-JSON codec bytes); a `{record}` wrapper for a publication is a client bug. Code publication revisions/concurrency are independent from application operation order and schema. Retry the original retained publication operation after an uncertain reply; never sign a replacement against a guessed head. Publish only the dedicated authored output, not private handles, identities, native journals or key material.

## Report the actual boundary

State which agent program or integration actually consumes application work and how long it remains available. Name the exact prerequisite, observed code/status, retained identity/operation, and next authorized action without exposing secrets. Report exact checks and untested boundaries under [delivery](AGENT_DELIVERY.md). An installed adapter, source change, static preview or old successful release is not a verified live replacement. No troubleshooting step authorizes an unrequested production deployment, storage wipe, compatibility stack or migration reader.

Ordinary application commands, queries and live signals travel through peers. With a direct connection, the host can remain idle during those edits. Relay connections carry encrypted peer traffic through the host and consume bandwidth; coarse discovery renewal and explicit control/publication calls also use it. Do not interpret zero host application writes as a failed save, or claim zero host traffic for a relay-backed session.

The ordinary host MCP endpoint administers host controls; it does not run domain
commands or wake an agent conversation. For application tools, event catch-up and
the `open_tendriller_inbox` card, use the separate
[ChatGPT setup and recovery guide](CHATGPT_INTEGRATION.md#troubleshoot-setup).

## A connected page does not get an assistant reply

Read [same-conversation delivery](CONVERSATION_DELIVERY.md) and identify the exact
blocked stage: worker absent, host admission unavailable, reauthentication,
refused receiver admission, admitted turn without receipt, or receipt without
answer. `tendril chat read` shows each message with its receipts (seen, thinking, done,
error) and replies, which is the actual acknowledgement and answer.

Keep the last handled cursor, request references and uncertain operation inputs.
Do not resubmit a request, switch to the latest thread or create a replacement
application to hide the failure. Stop only the worker while leaving its native
owner connected to check that the assistant indicator becomes stopped or stale.
After repairing/rearming the selected route, verify active-turn injection for
Codex and repeat the idle two-request rehearsal in the same existing conversation.
If notices wait until a busy turn completes, inspect whether the configured
receiver is using `turn/steer`; plain `codex queue` intentionally waits and cannot
satisfy active delivery. Preserve explicit interruption and uncertain admissions
rather than starting a competing turn or silently repeating the notice.
