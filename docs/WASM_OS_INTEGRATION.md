# Wasm OS integration

The [Wasm OS roadmap](https://github.com/werg/chronolog-os/pull/5) spans Chronolog, the Wasm OS and Tendriller. Tendriller owns the transition from a guest's build to an authorized page publication, inspection of page processes, and scheduled wakeups.

Keep release signing, private page keys, and writes to the page log in the participant that already holds those capabilities. An OS request alone grants no rights to change a branch. A blind page host can schedule a wakeup but cannot read private process state.

## Build a public branch preview

On a public page with the new shell and `tendril-build`, run `chronolog preview /mnt/app --branch review`. In Commons use the shared machine and a user allowed to write the staging directory (`/.chronolog/` on the drive). The printed URL is the proposed route. The live page changes after a publisher approves the staged tree.

- In Commons, set the branch to `review`, select **Review shell preview**, inspect the file list and hashes, then select **Publish preview**.
- In local MCP, call `page_os_preview` with `page`, `osName` (defaults to `dev`) and `branch`. Pass back the returned `treeRoot` to publish the files you reviewed. Running a shell command through `page_tool_run` requires `preview: false` to persist the intent.

The owner checks the manifest, file sizes, hashes, release tree, visibility and default route before publication. A changed tree requires a fresh review. A release uses the existing log signer and asset route. Private pages use the encrypted workspace workflow.

The bundled preview reader in `session/wasm-os-preview.mjs` comes from `@chronolog/wasm-os/src/preview.mjs` in [the companion pull request](https://github.com/werg/chronolog-os/pull/5). Refresh it with the bundled Commons shell when updating that protocol.

## Inspect processes

The kit includes the Commons template, its Wasm shell and Oxc compiler. New Commons pages bind the `procs` topic to `chronolog/proc-tree` without approving arbitrary programs. Set the descriptor list on that topic with the page owner before spawning processes. Reopening a page preserves any binding already configured.

The live Processes panel and the approved hosted MCP routes `page_proc_list`, `page_proc_fork`, `page_proc_deliver` and `page_proc_signal` use the same application interface. The reducer checks the caller’s per-process permissions. Older bindings show dashes for missing fuel and file descriptor metadata until upgraded to the [companion runtime](https://github.com/werg/chronolog/pull/37).
