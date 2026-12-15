# Hosted @cloud coding

The server accepts an explicitly addressed `@cloud` message from a signed-in participant on an opted-in, publicly readable page with a public, non-Paranoid log. A signed-in visitor qualifies through the page’s signed open-writer policy. The endpoint sends only the addressed message and its fixed system instructions to Workers AI. A result contains an answer and optionally one proposed source file. The endpoint does not retain prompts, inspect page files, hold a page key, run tools, write to the log, or apply a proposal.

The hosted Worker configurations bind Workers AI as `AI`. Local and test configurations omit this binding. Apply the D1 migrations with the normal service deployment before enabling an allowlist. In the hosted Worker environment, set `CLOUD_AGENT_PAGE_IDS` to exact comma-separated public page IDs only after each current page owner explicitly opts in. The old Desktop demo was retired. Check each environment’s current allowlist and the page’s availability endpoint. A recreated page needs fresh consent and its own ID. Remove an entry when consent is withdrawn or the owner changes.

A Pro, Team, Unlimited or eligible premium-grant account may make up to eight requests per UTC day. After the premium owner explicitly agrees to sponsor signed-in Free participants, the operator can also add an already-enabled page ID to `CLOUD_AGENT_SPONSORED_PAGE_IDS`. Such requests use the visitor’s own eight-request limit and the shared page allowance. They do not consume the owner’s personal allowance or create a customer charge. Each page has a 24-request daily cap and the service has a 24-request daily cap. Failed and interrupted reservations count. The account and page permit at most one and three active reservations, respectively, and abandoned reservations release those active slots after three minutes.

Send a same-origin `POST` to `_tendril/agents/cloud` with JSON `{ "requestId": "<UUID v4>", "text": "@cloud <message>" }`. The message may be up to 2 KiB. Availability is a `GET` of the same path. A signed-in requester can recover their response from `GET ?requestId=<UUID>` or repeat the exact `POST`. The response is at most 14 KiB. Only a prompt hash, reservation, and successful result stay in D1 for recovery, and a scheduled pass prunes records older than seven days. The provider call is never repeated for a still-retained request ID. The result is a draft delivered to the requester and carries no server signature for use in peer messages.

The binding calls [`@cf/qwen/qwen2.5-coder-32b-instruct`](https://developers.cloudflare.com/workers-ai/models/qwen2.5-coder-32b-instruct/) without tools or streaming. Output is capped at 1,200 tokens.


## Free allocation trial

Production lists the public Chronolog OS demo in both `CLOUD_AGENT_PAGE_IDS` and `CLOUD_AGENT_TRIAL_PAGE_IDS`. On this page, signed-in Free participants can test three requests per UTC day without a subscription change. Remove the trial entry to restore normal premium eligibility. The 24 daily reservations are shared by all pages on the service. Only production enables a trial.

At [Cloudflare’s published rates](https://developers.cloudflare.com/workers-ai/platform/pricing/), budgeting 3,072 input tokens including the template and 1,200 generated tokens per call puts 24 requests under 7,100 Neurons. This estimate leaves headroom within the daily 10,000 Neurons shared by the Cloudflare account. Monitor other Workers AI use on the same account. A paid Workers account can incur overages. No fallback model is configured.
