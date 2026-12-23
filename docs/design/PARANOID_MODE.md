# Paranoid mode

> **Decisions (product owner, 2026-11-29):**
> - One per-page switch turns off every optimization that trades security for speed.
> - The page's own log holds it, so every device and the host read the same value.
> - An account default (`defaultParanoid`) holds for pages agents create, and the host enforces it.
> - A user with the preference on sees every page they take part in that is not paranoid flagged. The preference itself is never put on any log.

Status: implemented on page logs.

## 1. Representation

A page is paranoid when its log's `admission_mode` is `approval` (and `approval_scope` is `every`). A signed-in device's host attestation then only asks to join: an administrator approves it, the owner's own account included, and the device shows `phase: 'waiting-approval'`. `attested` is the other mode and appears in no Tendriller API; Tendriller exposes the mode only as *paranoid*.

- **Create:** `tendril page new … --paranoid` (or the account default) writes the mode into the genesis. `tendril page init --paranoid` does the same.
- **Switch:** `tendril page paranoid <slug> [on|off]` (no value prints the state) and `admission.paranoid(on)` (page owner API). Turning it on sets both relations and removes the keyrings that open the page without an approval (the host's, Home's, passkeys', invite links' and an earlier recovery code's), which rotates the page keys. `admission.paranoid(true, { recoveryCode })` first enrolls the page's own recovery code: 32 random bytes made on the person's device and never sent, for this page alone. Turning it off sets `attested` and `unnamed` again.
- **Authority rule (Chronolog):** any admitter may require approval. Lifting it needs `govern`, and an agent's device can never lift it (`AUTHORITY_UNAUTHORIZED`), so a compromised agent cannot turn it off. With a governing quorum set, lifting becomes a proposal.
- **Getting back in:** once every approved device is gone, the recovery code (`admission.recoveryCode.open`) or trusted contacts (`recovery.*`) let a new device in, with nobody else online. The code's keyring is an owner and signs the approval itself, so it does not rest on what the host says about the account; whoever holds the code gets in. The page therefore asks for the next code right after one was used, and the used one stops working when the next is kept. With a governing quorum there is no code: no single key may bring anybody back. **Devices and access** hands over the code before the switch takes effect; going on without one is a choice of its own, and the page then says that nobody can bring its devices back.
- **Effect:** from the op onward. Members admitted earlier stay; review them with `tendril page devices <slug>`.

## 2. What it turns off

| Optimization | Paranoid behaviour |
| --- | --- |
| Attested auto-admission of signed-in devices, agents and invitees | every device waits for an administrator's approval (`session/log-admission.mjs`) |
| Passkey, Home, invite and central-access keyrings | none: setup is refused and existing keyrings are removed, so every key holder was approved by an administrator or by the owner's own recovery code or contacts (`session/log-central-access.mjs`, `server/src/central-access.ts`, `session/log-home-keyring.mjs`) |
| Home managing the page | Home cannot act on it (`HOME_PAGE_PARANOID`) |
| Hosted MCP (host-trusted) | `connect` refused with `paranoid_hosted_mcp` (`server/src/mcp-participant.ts`) |
| Verified checkpoints | none published and none accepted; every reader replays (`docs/VERIFIED_CHECKPOINTS.md`) |
| Host-held recovery storage | passkey and hosted recovery refused (`private_recovery_only`, `server/src/home-recovery.ts`) |
| Public branding and third-party public dependencies in two-layer private builds | forced off: only the generic Tendriller shell, Worker/WASM and `@tendriller/kit` stay in the public layer (`contract/sandbox-package.mjs`) |

Kept in every mode: computation verification.

**Not coverable by a page flag:** the host-served boot shell on first visit (every web page trusts the host for its first code load; two-layer encrypted publications reduce that to one generic, auditable shell), and discovery presence and relay metadata, which the host sees on every page.

## 3. Account default

`accounts.default_paranoid` (D1 migration `0012_paranoid.sql`) is set in the dashboard settings, with `PATCH /api/account/settings { defaultParanoid }` and the agent action `account.settings`. It is read-only for agents: `GET /api/agent` carries `account_defaults: { paranoid }`, and `tendril page new` applies it (`--no-paranoid` cannot override it). The host enforces it: creating a page whose genesis is not paranoid under an account that requires it fails with `400 paranoid_required` (`server/src/paranoid.ts`).

## 4. Flagging pages a paranoid user takes part in

- **In the page:** when the host serves a navigation document to a signed-in viewer whose account prefers paranoid pages and the page is not paranoid, it adds `paranoia: { notice: [...trades] }` to that document's `__TENDRIL__` config (`viewerParanoiaNotice`, `server/src/files.ts`). The trades are read from the page log (`auto-admits-devices`, `keyrings`, `hosted-mcp`). Such a document is served `no-store`; the runtime takes `paranoia` out of the configuration at start. The preference exists only in D1 `accounts` and reaches only that viewer's own documents and the account's agents. Nothing goes on any log.
- **Dashboard and `tendril pages` / `tendril status`:** read `tendrils.paranoid` and `page_participants` (migration `0012`). **Open:** nothing writes either now, so `paranoid` reads null (no badge, no `not paranoid` flag) and "Shared with you" is empty. Wire them to the page log's `admission_mode` and member accounts, or compute the flag per request.

## Open questions

- Should paranoid also require `minSuite: 'mlkem'` for new epochs? It is a confidentiality floor, not a speed trade, so it is left out.
