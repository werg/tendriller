# The OS image, once per host

> **Status:** design, not built. To build after the demo-flagship merge (owner, 2026-12-14).
> Tracker: `~/.local/share/chronolog-rework/TRACKER.md`, "Shared OS image".

## Problem

A Desktop's built-in `/pkg` commands (nano, sqlite3, bc, the image's Python and C toolchain, and
the job builds of its terminal programs) come from `@chronolog/wasm-os-nixpkgs`. That is about 48
MB packed and 137 MB unpacked: 4,493 files, which the CAS stores as roughly 10,000 nodes, since
blobs are cut into 64 KiB chunks. Chronolog OS (os-devline 33afe5d) pins the whole image in every
OS descriptor, `createOs` → `installOsHost` → `preinstalledPackages`. It now throws
`PREINSTALLED_IMAGE_MISSING` when the package is not installed.

That has two costs today:

- **Every Desktop page stores the whole image.** Binding `os/<name>` declares the descriptor as
  content. The authoring device publishes everything reachable from it that the service does not
  hold (`LogSession.publishContent`, which walks `cas.reachableExcept(roots, hostHolds)`).
  `hostHolds` only knows what this session uploaded. So creating a page uploads about 137 MB from
  the creator's device into the page's own R2 prefix (`t/<tid>/…`). The same bytes are stored
  again for every Desktop, every fork and every reset.
- **An installed kit, CLI or binary cannot create a Desktop.** The kit copies `wasm-os/src` but
  does not ship the image. Outside a Tendriller checkout, `createOs` throws. The owner accepted
  this until this design is built. Before the os-devline OS, a missing image quietly gave an empty
  `/pkg`, so production Desktops have never had these commands.

## Design

### What is pinned

The image is one content root, the **image root**: a CAS tree whose entries are the image's
packages (`{ command: pkgRef }`), its job descriptors and its Python and Clang indexes. Each
package is the existing `putWasiToolPackage` DAG, and its blobs are 64 KiB chunk DAGs.

The OS descriptor pins `image: casRef(imageRoot)` (one link) instead of inlining every package
reference. The binding's `config.image` digest (`osImageDigest`) is derived from the same root.

Two things follow:
- One hash names the image wherever it is. A page's facts carry only that reference.
- Upgrading the image is a new root. `upgradeOsServices` already replaces the image keys of a
  binding (`IMAGE_KEYS`).

This needs a change in chronolog-os: `createOs({ image })` takes a root reference, and
`imagePackages` writes the root node. The package map is read from the root lazily, so creating a
Desktop needs only the root node, not the bytes.

### Where the nodes live

- **One host-wide store, `shared/cas/v1/<hash>` in the `FILES` bucket.** It holds public nodes
  only, in the same canonical encoding the page log's CAS stores.
- **What may go in:** a node enters only if it is reachable from an **admitted image root**. The
  host's release manifest lists those roots, as it lists its runtime and pinned verifiers.
  Operators admit a root with the release that ships the matching kit. Pages cannot put arbitrary
  bytes there, so it is not a way around page quotas.
- **The page log's content store layers on top.** `openStatelessLogHost` gives the service a
  `casStore` that reads the page's own prefix first, then the shared store. `getContent` and
  `hasCasNode` answer from either. Writes always go to the page's prefix.
- **Garbage collection:** the page's sweeper (`sweepNotaryGarbage`) and content retention never see
  shared nodes, because they are outside `t/<tid>/`. Shared roots follow their own retention rules
  (see "Retention" below).
- **Edge cache:** reads go through `immutable-cache.ts` keyed by SHA-256 with
  `sharedPublicContent`. A node is immutable and public, so one data center's cache serves every
  page that uses the image.

### Lazy fetch, by node

Nothing reads the whole image:
- A device that runs `/pkg/nano` resolves `image → packages → nano → blob chunks`.
- It fetches those nodes on demand through the content puller (`content-pull.ts`: windowed,
  multi-source). The sources are the local CAS, the page's service (which now reads through to the
  shared store) and linked peers.
- The descriptor's other packages are never fetched by a device that does not run them.
- A Desktop that opens and runs nothing from `/pkg` fetches the root node and the package map
  node: a few KB.

### Peer serving and hash checks

The log names only hashes. The design adds no trust in the host:
- Any holder can serve a node: the host's shared store, a linked peer (its fact lane already
  carries content), a device's local cache, or another host that has the image.
- A reader checks every node it takes: the bytes must hash to the requested hash under the CAS
  encoding. A source that sends anything else is dropped for that node, and the puller retries
  another source.
- No signature is involved, because the hash in the signed descriptor is the commitment.
- A self-hosted or no-host page works the same way: its peers serve the nodes, or a device imports
  the release tarball locally (below).
- **Across hosts** (decided 2026-12-14): a host may serve image nodes to pages on other hosts.
  - The nodes are public and every reader checks their hashes, so no trust is needed.
  - These requests are rate-limited per requester, as other public content is.
  - A page on host B can therefore list host A's shared store as one more source for the puller.

### Upload path

Who fills the shared store, once per host per image:

1. **At deploy.** The release step fetches the image tarball with `scripts/fetch-artifacts.mjs`
   (SHA-256 pinned in `test/artifacts/external.json`). It converts the tarball with
   `imagePackages` into nodes, writes the missing ones to `shared/cas/v1/`, and lists the root in
   the release manifest. This is the normal path. It is idempotent: nodes already present are
   skipped by a `head`.
2. **From setup or the kit, if the host lacks it.** Setup knows the image root: it ships as a
   small constant in the kit with its SHA-256, or it reads it from the installed package.
   - Before binding, setup asks the service whether it holds the root completely (below).
   - If not, and the root is admitted, setup uploads the missing nodes once through a
     `put_shared_content` call. The service checks each node's hash and that it is reachable from
     an admitted root, then stores it in the shared store.
   - Every later page on that host uploads nothing.
   - If the root is not admitted, setup does not upload it into the page. It fails with a clear
     message: an operator has to admit the image.

**Skipping the upload needs a Chronolog change.** `publishContent` must stop its walk at a root the
service already holds completely. The plan:
- Add a probe, `holdsContent(roots) → roots held completely`, before the walk, and seed
  `#hostHolds` with the answer.
- The service answers "complete" for a shared root, because admission guarantees the shared store
  holds its whole graph.
- The probe only shortens the walk. If it is wrong, the next `getContent` misses and the reader
  falls back to peers.

**An installed kit without the image.** Once the host holds the root, setup needs only the root
reference. The kit then binds a Desktop without the 137 MB package and without throwing. A device
running a command fetches only that command's nodes.

### Storage and transfer cost

| | Today (per Desktop page) | Shared (per host, per image version) |
| --- | --- | --- |
| R2 bytes | about 137 MB per page (and per fork or reset) | about 137 MB once; a page stores one reference |
| R2 writes | about 10,000 puts per page creation (about $0.045 at $4.50 per million) | about 10,000 once |
| Creator's upload | about 137 MB over their uplink before the Desktop is complete | none (the host has it) |
| Reader traffic | lazy either way: only the commands run | the same, but edge-cached by hash across pages |

Storage alone is small: 137 MB of R2 is about $0.002 a month. The real costs today are the
creator's 137 MB upload, which is a UX problem on a slow link, and the per-page write burst. Both
go to zero per page.

## Work, by repository

- **chronolog-os (wasm-os):**
  - The image root node: `imagePackages` returns it.
  - The descriptor pins `image`, and the package map is read through it.
  - `createOs({ image })` works without the package installed.
  - Tests: the same root from the tarball and from the checkout; a descriptor with only the root
    runs a command after fetching only that command's nodes.
- **Chronolog (peer-session):**
  - The `holdsContent` probe and the service answer that backs it.
  - `publishContent` seeds `hostHolds` from the probe.
  - Tests: a page binding a held root uploads zero nodes; a wrong "held" answer still lets
    readers fetch from a peer.
- **Tendriller:**
  - Host:
    - the shared store and the layered `casStore`;
    - admitted image roots in the release manifest;
    - the deploy step that fills the store;
    - `put_shared_content`, restricted to admitted roots and checked per node;
    - GC that leaves shared nodes alone;
    - the per-root last-served day and the retention sweep (see "Retention");
    - cross-host serving under the per-requester public rate limit.
  - Kit and setup: the image root constant and the probe-then-upload step.
  - Tests:
    - two pages with Desktops add no page-prefix bytes for the image;
    - a page reads a command's nodes through the shared store and the edge cache;
    - a peer serves a node when the host is down;
    - a tampered node is refused;
    - a non-admitted root is refused by `put_shared_content`;
    - retention:
      - a cold root that no release lists survives until its 90-day grace ends, then is collected;
      - the current release's root is never collected;
      - a sweep interrupted midway and run again ends in the same state;
      - many chunk reads in one day cause one last-served write.
  - Bench: the Desktop creation upload drops from about 137 MB to about 0.

## Retention

Decided by the owner on 2026-12-14.

- **Hot images stay.** An image root is hot if either of these holds:
  - a page on the host references it. The host records a root's referencing pages when a binding
    names an admitted root, and drops them when the page is deleted or upgraded off it;
  - any of its nodes was served in the last 30 days.
- **The current release's image is never collected,** whether hot or cold.
- **A retired, cold image is kept for a grace period.** A root that no release lists and that has
  gone cold is collected only once 90 days have passed since its last use.
- **Last use is tracked cheaply, per root.**
  - Each root has a last-served day. A serve updates it at most once a day: the Worker compares it
    with today's date (cached per isolate) and writes only when the day has changed.
  - Reading a node never writes anything else.
  - A node maps to its root through the admission index written when the root was admitted, so a
    read does no graph walk.
- **Collection is a periodic sweep, idempotent and resumable.**
  - It picks the collectable roots and records each one as `collecting` before deleting anything.
    From then on, a read of that root's nodes falls back to peers.
  - It deletes the root's nodes in pages, keeping a cursor. A node that another root still
    reachable from a kept root also uses is skipped: admission records which roots each node
    belongs to.
  - It removes the root's record last.
  - An interrupted sweep resumes from the cursor. Running it again over a finished root does
    nothing.

Pages still bound to a collected image keep working. Their peers serve the nodes, and
`upgradeOsServices` moves them to the current root.
