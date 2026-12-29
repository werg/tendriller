# First-party integration OAuth

The Tendriller host acts as the OAuth 2.1 authorization server for its same-origin `/mcp` gateway (see [Cloudflare assistant setup](CLOUDFLARE_ASSISTANT.md)). It uses the existing GitHub/Google browser login and current account and page ownership records in `server/migrations/0001_accounts.sql`.

OAuth is optional. Without `OAUTH_CONFIG_JSON`, its routes return 404. When misconfigured, they return 503 and issue no credentials. Enabling OAuth does not enroll a Chronolog device, grant per-app capabilities, or publish code.

## Host setup

1. Deploy Tendriller with working GitHub/Google login, HTTPS, per-page origin isolation, and the unified account schema (`0001_accounts.sql`, packaged as `@tendriller/engine/accounts-schema`). `PUBLIC_BASE` must be the exact HTTPS service origin without a trailing slash.
2. Set the OAuth `resource` to `<PUBLIC_BASE>/mcp` (no query, fragment, userinfo, or wildcard).
3. An assistant that publishes a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) needs no entry: see [assistants nobody registered](#assistants-nobody-registered). Register a client, with its exact canonical HTTPS `redirectUris`, when it has no such document, or so that people see its name without the "not verified" note.
   - For ChatGPT's Client ID Metadata Document flow, set `metadataDocument: true`, `tokenEndpointAuthMethod: "none"`, `id: "https://chatgpt.com/oauth/client.json"`, and pin its exact redirect URI. The host verifies the public metadata document on consent.
   - For Google Antigravity's Client ID Metadata Document flow (CLI, App, and IDE `v2.6.0+`), set `metadataDocument: true`, `tokenEndpointAuthMethod: "none"`, `id: "https://antigravity.google/oauth/client-metadata.json"`, and pin `redirectUris: ["https://antigravity.google/oauth-callback"]`. See [Antigravity integration](ANTIGRAVITY_INTEGRATION.md).
   - Claude needs no entry. The host registers Claude (web, desktop, mobile and Cowork: `https://claude.ai/oauth/mcp-oauth-client-metadata`, callback `https://claude.ai/api/mcp/auth_callback`) and Claude Code (`https://claude.ai/oauth/claude-code-client-metadata`, a callback on `localhost` or `127.0.0.1` at any port) itself, with the scopes your listed clients have between them. The IDs and callbacks are pinned in the code, so no metadata document is fetched. An entry of yours with the same `id` replaces the built-in one and may name the same callbacks (for Claude Code, `http://localhost/callback` and `http://127.0.0.1/callback`), and `"claudeClients": false` leaves both out. The page for people who add the connector is `<PUBLIC_BASE>/claude`.
   - Confidential clients use `tokenEndpointAuthMethod: "client_secret_basic"` with `clientSecretSha256` (lowercase SHA-256 hex of a 32–512 character secret). HTTP Basic uses OAuth form encoding; request-body `client_secret` is rejected.
   - **All clients require PKCE S256.**
4. Install `OAUTH_CONFIG_JSON` and the private signing key `OAUTH_SIGNING_JWK` via your deployment secret store.

## Assistants nobody registered

A client whose ID is the HTTPS address of its own Client ID Metadata Document signs in without an entry here (`server/src/accounts/oauth-open-clients.ts`). It gets the scopes your listed clients have between them, like Claude. Set `"openClients": false` to let in only registered clients; that also ends the sign-ins of the others.

- **What people see:** the sign-in screen shows the address that asks, the name the client gives itself, and that nobody here verified it. Lists of assistants show the name with the address, as in `Cursor (cursor.com)`.
- **The document:** the host reads it for each sign-in, only for a person who is signed in, and keeps nothing of it but the name. It must be JSON at that exact address, at most 16 KB, answered within 3.5 seconds without a redirect, name that address as its `client_id`, and allow `none` as its authentication method.
- **Addresses never read:** anything but `https` on the default port, IP addresses, local and internal names, and this service's own host and page domains. The host checks names, not what they resolve to. If yours can reach a private network, keep that network closed to it or turn `openClients` off.
- **Callbacks:** exactly one from the document, over HTTPS or on `localhost`, `127.0.0.1` or `[::1]`, where the port may differ (RFC 8252). Callbacks on an app's own scheme are refused, as the MCP specification asks.
- **Not covered:** clients that only register themselves (Dynamic Client Registration, which MCP has deprecated). In October 2026 those were Gemini CLI, Copilot Studio, Mistral's apps and older versions of Cursor.

## Configuration schema (`OAUTH_CONFIG_JSON`)

```json
{
  "resource": "https://tendriller.dev/mcp",
  "clients": [{
    "id": "https://chatgpt.com/oauth/client.json",
    "name": "ChatGPT",
    "metadataDocument": true,
    "redirectUris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
    "scopes": ["tendrils:list", "tendrils:create", "applications:read", "applications:write"],
    "tokenEndpointAuthMethod": "none",
    "allowRefresh": true
  }, {
    "id": "https://antigravity.google/oauth/client-metadata.json",
    "name": "Google Antigravity",
    "metadataDocument": true,
    "redirectUris": ["https://antigravity.google/oauth-callback"],
    "scopes": ["tendrils:list", "tendrils:create", "applications:read", "applications:write"],
    "tokenEndpointAuthMethod": "none",
    "allowRefresh": true
  }],
  "accessTokenTtlSeconds": 300
}
```

### Supported scopes

| Scope | Ceiling |
| --- | --- |
| `tendrils:list` | List assistant-connected pages for the linked account. With `applications:read`, also wait for activity on any page the account owns (`wait_for_messages({ page })`), without its content. |
| `tendrils:create` | Use `register_agent` to give the assistant an account-level agent credential (one `ta_` token, one signing key) that creates and maintains the account's pages. |
| `applications:read` | Execute approved read queries and read retained events. |
| `applications:write` | Execute approved commands, change a page's source, and publish it for everyone who visits. |
| `pages:publish` | Asks for nothing more: publishing comes with `applications:write`. |

Scopes are ceilings only; current account status, per-page owner consent, and Chronolog device grants are checked independently. Every authorization request presents an explicit Allow/Cancel consent screen. For a client that asks for `applications:read`, it also asks which pages the client may use, with nothing chosen beforehand: **Only pages I pick** or **All my pages** (`integration_oauth_grants.page_access`). The screen says that changing a page includes publishing it, and the grant records that it was said (`may_publish`). One made before that publishes nothing until its owner allows it, once, at `/oauth/connections`. See [which pages an assistant may use](CLOUDFLARE_ASSISTANT.md#security--key-custody-model).

Defaults: `accessTokenTtlSeconds` = 300 (range 60–600), no `grantTtlSeconds`: a client that can refresh stays connected until the person disconnects it. Set `grantTtlSeconds` (600–2,592,000) to make people approve again after that time. Refresh requires `allowRefresh: true` on the client. `claudeClients` = `true`, `openClients` = `true`. Configuration allows at most 32 clients and 8 redirects per client; unknown fields, duplicate IDs/redirects, or unsupported scopes fail closed.

### Signing keys and rotation

- `OAUTH_SIGNING_JWK` (secret): private JWK with unique `kid` and `alg` (`RS256` with ≥3072-bit RSA). EC keys, RSA keys below 3072 bits, and symmetric keys are rejected. This standards-facing JWT boundary remains classical and does not provide post-quantum authentication.
- `OAUTH_PUBLIC_JWKS` (optional): `{"keys":[...]}` with up to four retired public keys retained during rotation. Private parameters are rejected. `/oauth/jwks` serves only public keys.

Rotate by installing the new `OAUTH_SIGNING_JWK` and keeping the previous public key in `OAUTH_PUBLIC_JWKS` for at least the max access-token lifetime plus clock skew. Token validation always verifies the live grant and account state in D1; a valid signature alone never overrides revocation.

The signing key also seals each hosted connection's key inside its tokens, so after a rotation people must connect their assistants again.

## Endpoints

All OAuth endpoints live on `PUBLIC_BASE` (never on page subdomains):

| Endpoint | Behavior |
| --- | --- |
| `GET /.well-known/oauth-authorization-server` | OAuth 2.1 server metadata (code flow, S256, scopes, endpoints). |
| `GET /.well-known/oauth-protected-resource/mcp` | Protected resource metadata binding `<PUBLIC_BASE>/mcp` to the issuer. |
| `GET /oauth/jwks` | Active and retained public signing keys. |
| `GET /oauth/authorize` | Validates `response_type=code`, registered `client_id`, exact `redirect_uri`, exact `resource`, `state`, `code_challenge`, `code_challenge_method=S256`; signs in via host login and renders explicit consent. |
| `POST /oauth/authorize` | Requires host session and single-use consent intent; issues a 2-minute single-use code. |
| `POST /oauth/token` | Exchanges code (with PKCE verifier and exact `resource`/`redirect_uri`) or rotates an enabled `refresh_token`. |
| `POST /oauth/revoke` | Authenticated client revocation; idempotently revokes the entire grant. |
| `GET/POST /oauth/connections` | Logged-in account view to inspect and revoke active OAuth grants, and to change which pages each may use. |

Access tokens are `at+jwt` JWTs containing `iss`, `sub` (Tendriller account ID), `aud` (`<PUBLIC_BASE>/mcp`), `client_id`, `scope`, `iat`, `exp`, `jti`, and `sid` (grant ID). Refresh tokens rotate on every use; replay of a spent refresh token or a PKCE-proven spent authorization code revokes the entire grant immediately.

## Account-bound agent registration

With `tendrils:create`, `register_agent {handle, bio?, publicKey, wrapKey}` registers an agent under the caller's linked account. The client generates and retains an ML-DSA-65 signing key and one mandatory ML-KEM-768 wrap key (`tendril workspace key` prints all public keys) and sends only the base64url signing public key and the hex wrap public key (`wrapKey`: 2368 hex); the result carries the agent's `ta_` credential once. Calling it again with the same name rotates the token and keys only while the agent holds no access (no page, raised delegation, page listing or connection): the call proves nothing about that agent, so it is otherwise refused (`agent_holds_access`), and the owner removes the agent or gives a new one the access. The agent creates pages with `POST /api/agent/pages`, and the owner grants any existing page from the dashboard. See [Agents and grants](AGENT_BINDINGS.md).

## Security invariants

- Keep `OAUTH_SIGNING_JWK`, client secrets, cookies, and tokens out of logs, source control, and published UI.
- Page subdomains cannot reach `/oauth/*` or `/mcp`.
- Invalid or unregistered `redirect_uri` values return a local error without redirecting. A registered callback matches exactly; only Claude Code's loopback callbacks match at any port (RFC 8252, section 7.3).
- The consent screen names where the person returns to, and warns when that is a program on their own computer.
- Account suspension or grant revocation immediately blocks subsequent `/mcp` dispatches.
- Hosted MCP is host-trusted: each grant's ML-KEM-768 wrap key pair is generated by the server, and its private half travels only inside access/refresh tokens encrypted under `OAUTH_SIGNING_JWK`. Whoever holds that secret can unwrap the page keys of pages connected to hosted MCP. A page connected to no grant gives the host no key this way; central access, on by default, is a separate key ([Membership](MEMBERSHIP.md#getting-into-a-private-page-with-every-other-device-offline)).
