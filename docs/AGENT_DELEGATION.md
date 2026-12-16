# Acting for an account owner

Choose the smallest permission that completes the task. An account-linked
agent can prepare a team action without opening a Personal Home, receiving
a page grant or borrowing a browser session.

## Check before working

Run the intended change with `--check`, for example
`tendril team mount research notes my-notes --check`. The CLI resolves
the same page ID and asks the service without opening Home or creating a
request. The answer describes the agent's authority for this exact operation.

| Result | Next step |
| --- | --- |
| `permitted` | Run the command normally. The server checks again when writing. |
| `owner_review` | Run normally to request a decision. Show the owner the review link. |
| `blocked` | Follow `next`. For `release_owner_required`, request a review so the owner can link GitHub there. |

A check never reserves a name or guarantees that a future change will
succeed. Account links, roles, pages and routes can change before execution.
Other clients POST the same body to `/api/agent/requests/check`.

## Repeat work on a team

A team owner can select **Approve and allow repeats for 7 days** when
reviewing a mount or unmount. The default **Approve once** grants nothing
further. Repeats are limited to that agent, account, team ID, action and
normalized path. A mount also fixes the page ID and kind. The agent can
replace a later mapping at that path or remove it with a separate unmount
permission. There is no wildcard or automatic renewal.

Open **Connected Agents → Review or revoke repeat permissions** in Home
or visit `/review-agent/permissions` on the service origin. Removing a
permission restores one-time review. Previously completed changes remain.
A revoked agent, deleted team or loss of the owner role stops reuse.
Restoring a previous owner role does not renew access. Creating another team with the same slug does not inherit the permission.

## Set up releases

1. Run `tendril team actions`. Check `linked` and the advertised actions.
   A missing endpoint means the service has yet to ship owner review.
2. Run `tendril team setup-releases tendriller-team`. Give the owner the
   returned `reviewUrl` and retain the request ID. A pending request changes
   nothing. The link opens a review on the service origin. The owner checks
   the agent ID, team and effect, then approves once or declines.
   Have the owner use the usual sign-in for the account that owns the agent.
   A Google sign-in works. If GitHub is required, the review offers to link
   the specified account and returns to the same decision. Linking alone
   cannot approve the action. Send only the review URL. Never share an OAuth
   callback URL. If the browser loses the sign-in attempt, reopen the review
   in that same browser. Request a fresh review after expiry.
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
| Create a team, invite, mount, unmount or transfer | Check the command first. Use one-time review or the exact repeat permission | Keep invitation links in the owner browser. Check the recipient and role. |
| Provision Home, move its pointer, share a page | Owner browser | Add separate reviews with the page ID, old and new destination, recipient, role and expiry |
| Routine releases | Approved policy and verified CI jobs | Keep unattended work bounded to its repositories and protected workflows |
| Sign in, grant agents access, manage recovery, change spending or delete accounts | Owner browser | Explain the exact owner step. Keep credentials and authority changes with the owner. |

## Integrate another client

Use the existing agent client authentication on the service origin. GET
`/api/agent/requests` discovers operations. POST there with a JSON object
such as `{"action":"invite","slug":"research","role":"member","email":"a@example.org"}`.
A permitted change completes directly. GET `/api/agent/requests/<id>` reads that agent's receipt. Keep the ID
across retries. Identical pending requests share one review for 15 minutes.
After completion, use the receipt to check the outcome. A new submission can execute again under an active repeat permission.

Stop on declined or expired. For running, wait before checking again.
After an interruption, failed or unknown can mean partial effects. Inspect
the resource before resubmitting. Old records are pruned on new requests
a day after expiry. This is a short-lived receipt, not a permanent audit log.

When adding an action, validate and normalize every field before review,
describe the actual effect, recheck current ownership at execution and
return only the required result. Test rejection, replay and revocation.
Never accept a caller-selected endpoint or a generic account command.
