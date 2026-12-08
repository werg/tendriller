# Chronolog v2 Cutover, Export & Workspace Re-Enrollment

> Historical v2 transition notes. These commands do not migrate the unreleased ML-DSA-65 / mandatory ML-KEM-768 cutover. The current development protocol requires fresh identities and data; no cryptographic upgrade path is provided. Pages now run on Chronolog's page log (`docs/design/CUTOVER.md`): a page created for it starts a new log, so exported data is imported into that log and nothing is converted in place.

When a Tendriller host cuts over to a new incompatible storage namespace (such as the Chronolog v1 → v2 cutover), pre-v2 pages and device stores cannot migrate in place. This guide documents the exact account, token, and page lifecycle so existing workspaces can recover data cleanly without silent empty recreations.

## Account, token, and old-page lifecycle

- **Host-side state:** Cutting over to a fresh storage namespace retires pre-v2 Durable Object namespaces. Pre-v2 page URLs return HTTP `404` and render an actionable transition screen in browsers (instead of an opaque error) explaining that local data on admitted devices is untouched.
- **Agent tokens (`ta_…`):** Host-issued pre-v2 agent tokens may return `401 unauthorized: Invalid or revoked agent token` and the agent hub reports `revoked`.
- **Local state is never erased by the host:** Your workspace `.tendriller/agent/identity.sqlite` (ML-DSA-65 signing key), `.tendriller/agent/wrap-key.json` (ML-KEM-768 wrap key), `.tendriller/pages/<id>/` stores (`device.sqlite` for pre-v2 pages, `log.sqlite` for the page log), authored `pages/` source, and browser IndexedDB profiles remain intact locally.

## Recoverable cutover workflow

> **Rule:** Never silently recreate pages with empty state, and never treat receiving a breaking-change broadcast as migration completion.

### 1. Export and reconcile current data before upgrading

Before replacing your workspace kit or discarding old page references:

1. Keep the old workspace directory (or a full copy of `.tendriller/` and your v1 `pages/<slug>/domain.mjs`) intact.
2. Export materialized state from every local native page device and check for any pending offline edits on admitted browsers before closing them.
3. Save the exported domain JSON/SQL dump outside `.tendriller/` (for example `migration-exports/<slug>.json`) and verify record counts and pending edits.

### 2. Upgrade the workspace release kit cleanly

Avoid copying new same-version archives over `packages/` and running `npm install --package-lock-only` in place (which can retain stale integrity hashes in `package-lock.json`). An installed CLI from before `workspace upgrade` cannot run that command, so run the upgrader from the verified new kit's own tools archive (see [Build an app](BUILD_AN_APP.md) for verifying the kit). The previous release's kit had no `kit-files.json`, so also pass the verified kit this workspace was installed from:

```sh
KIT_DIR=$(mktemp -d) TOOLS_DIR=$(mktemp -d)
tar -xzf artifacts/tendriller-first-app-0.3.0-rc.17.tgz -C "$KIT_DIR"
(cd "$KIT_DIR/packages" && sha256sum --check --quiet SHA256SUMS)
tar -xzf "$KIT_DIR"/packages/tendriller-tools-*.tgz -C "$TOOLS_DIR"
node "$TOOLS_DIR/bin/tendril.mjs" workspace upgrade --workspace "$PWD" --kit "$KIT_DIR" --previous-kit artifacts/<previous-first-app.tgz> --plan
node "$TOOLS_DIR/bin/tendril.mjs" workspace upgrade --workspace "$PWD" --kit "$KIT_DIR" --previous-kit artifacts/<previous-first-app.tgz>
```

This preserves `.tendriller/`, `tendriller.json`, `pages/` and every application file the kit does not ship (for example your own helpers in `shared/` or bridges in `consumers/`). It replaces only unmodified kit files, stops with a reviewable plan (`workspace_upgrade_conflicts`) when a kit file was edited locally (rerun with `--keep-local` or `--force`), regenerates `package-lock.json` in a clean staging directory, runs `npm ci --ignore-scripts`, and verifies that every installed archive matches the immutable `composition.json` ID.

### 3. Re-enroll the same workspace agent (preserving signing & wrap keys)

If your previous `ta_` token returns `401 unauthorized`, re-enroll the existing workspace without creating a brand-new signing identity:

```sh
# Option A: Account-linked MCP route (reuse your existing keys)
# Register with your existing publicKey and wrapKey, save result, then:
npx tendril workspace reenroll --service "$TENDRILLER_ORIGIN" --credential .tendriller/register-agent-result.json

# Option B: Dashboard join code (Dashboard -> Your agents -> Add agent)
npx tendril workspace reenroll --service "$TENDRILLER_ORIGIN" --code CODE

# Option C: Unclaimed owner email (owner claims by signing into the first new page)
npx tendril workspace reenroll --service "$TENDRILLER_ORIGIN" --owner owner@example.com
```

`tendril workspace reenroll`:
- Reuses your existing `.tendriller/agent/identity.sqlite` and `.tendriller/agent/wrap-key.json`.
- Archives the previous `credential.json` and previous `tendriller.json` page map to `.tendriller/agent/credential.replaced-<ts>.json` and `.tendriller/migration-archive-<ts>.json`.
- Never deletes `.tendriller/pages/<old-id>/` stores (`device.sqlite` or `log.sqlite`) and never silently creates empty replacement pages.

### 4. Create v2 pages, import exported state, and verify

1. Update each page's reducer/domain to Chronolog v2 (ES Modules or `chronolog/sql` + `chronolog/rls`), bound to its topics as on-log `bind` registers (`tendril reducers`).
2. Create and initialize each replacement page (`npm run page:new -- <slug>`, `npm run init -- <slug>`, which creates the page's log), import your exported domain data and reconciled offline edits, and verify counts/views before publishing (`npm run deploy -- <slug>`).
3. Start `tendril agent run`, have the owner sign in to the new page URL, confirm device admission (the page's log service admits a signed-in device on its attestation; a Paranoid page needs an approval) and data convergence, and **only after verification succeeds** acknowledge the breaking-change broadcast:

```sh
npx tendril broadcasts ack <broadcast-id>
```

If you placed the migrated v2 workspace inside a subdirectory of your existing Codex conversation root (for example `--workspace /home/user/agent/v2` while the conversation runs in `/home/user/agent`), pass `--thread-cwd /home/user/agent` to `consumers/codex-queue.mjs`. The bridge verifies the exact thread cwd at startup, preserves checkpoint scope and retained pending states, and still addresses the v2 workspace path in notices.
