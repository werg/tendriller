# Acting for an account owner

Choose the smallest permission that completes the task. An account-linked
agent can prepare a team action without opening a Personal Home, receiving
a page grant or borrowing a browser session.

## Set up releases

1. Run `tendril team actions`. Check `linked` and the advertised actions.
   A missing endpoint means the service has yet to ship owner review.
2. Run `tendril team setup-releases tendriller-team`. Give the owner the
   returned `reviewUrl` and retain the request ID. A pending request changes
   nothing. The link opens a review on the service origin. The owner checks
   the agent ID, team and effect, then approves once or declines.
3. Run `tendril team request <id>` after the owner responds. Only
   `completed` indicates success. The result contains the public base URL
   and three log IDs. Verify them against the team and follow the
   [release guide](RELEASE_ADMINISTRATION.md#first-installation) to configure
   GitHub. The agent receives no release signing authority.

Setup requires the linked GitHub repository owner. It creates a missing
team, or requires ownership of the existing team. It leaves paused, changed
or recoverable policies for explicit review in Team Home. Team creation can
succeed even if activation fails. Inspect the team before requesting a retry.

## Choose a permission

| Work | Current path | Where to improve |
| --- | --- | --- |
| Read teams and account state | Personal Home with host:read for team list and show | Offer team-specific summaries without the full account dashboard |
| Change a page or publish | Existing page grants, scoped to the page and role | Show missing scopes before large builds or uploads |
| Create a team, invite, mount, unmount or transfer | Run the usual team command, then review once | Keep invitation links in the owner browser. Check the recipient and role. |
| Provision Home, move its pointer, share a page | Owner browser | Add separate reviews with the page ID, old and new destination, recipient, role and expiry |
| Routine releases | Approved policy and verified CI jobs | Keep unattended work bounded to its repositories and protected workflows |
| Sign in, grant agents access, manage recovery, change spending or delete accounts | Owner browser | Explain the exact owner step. Keep credentials and authority changes with the owner. |

## Integrate another client

Use the existing agent client authentication on the service origin. GET
`/api/agent/requests` discovers operations. POST there with a JSON object
such as `{"action":"invite","slug":"research","role":"member","email":"a@example.org"}`.
GET `/api/agent/requests/<id>` reads that agent's receipt. Keep the ID
across retries. Identical pending requests share one review for 15 minutes.
A second submission after completion requests a new decision.

Stop on declined or expired. For running, wait before checking again.
After an interruption, failed or unknown can mean partial effects. Inspect
the resource before resubmitting. Old records are pruned on new requests
a day after expiry. This is a short-lived receipt, not a permanent audit log.

When adding an action, validate and normalize every field before review,
describe the actual effect, recheck current ownership at execution and
return only the required result. Test rejection, replay and revocation.
Never accept a caller-selected endpoint or a generic account command.
