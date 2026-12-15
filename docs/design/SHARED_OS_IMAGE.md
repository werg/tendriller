# The OS image, once per host

> **Status:** being built (owner, 2026-12-14). Tracker: `~/.local/share/chronolog-rework/TRACKER.md`,
> "Shared OS image".
>
> - Built in Chronolog: the `holdsContent` probe, the service's read-through to a host's shared
>   store (`LogServiceOptions.sharedContent`), descriptors that name an image (`putWasiImage`,
>   `wasiProcV3Packages`), and a content read's fallback to linked peers (a `node-want` lane) and
>   other hosts (`LogSessionOptions.contentSources`) when the host is down or sends a node that
>   does not hash to its name (396061fc).
> - Built in chronolog-os: the OS image root (`putOsImageRoot`, `osImageRoot`), descriptors and
>   job builds that name the image, and `createOs({ image })` / `upgradeOs({ image })`, which
>   read only the root node (fa86769).
> - Built in Tendriller: the shared store, admission, `put_shared_content`, cross-host serving,
>   retention, the page service reading through to the store, page references, the setup's
>   probe-then-upload, the release's `osImages`, the deploy fill step and the creation
>   benchmark ([below](#as-built-in-tendriller)).
> - Still to do: the Chronolog pin carrying 396061fc, the wasm-os repack carrying fa86769 (until
>   then setup finds no `osImageRoot` and pins the image in the page as before), passing another
>   host's shared route as a `contentSources` entry in the page runtime, and a run of
>   `npm run bench:desktop-create` for the measured bytes per page.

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

- **One host-wide store, packs under `shared/packs/v3/` in the `FILES` bucket.** It holds public
  nodes only, as Chronolog's CAS stores and sends them (`encodeCasBody`): a compressed frame of
  the node's canonical bytes, or the canonical bytes where compressing saves too little. A node's
  name is still the hash of its canonical bytes. A pack is one upload call's nodes, so a fill
  writes a few objects per call, not several per node. (v3 began with this form; the store of
  the v2 form, canonical bytes, is not read, and a host fills v3 afresh.)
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
   `imagePackages` into nodes, sends the ones the host names missing
   (`scripts/fill-shared-images.mjs`), and lists the root in the release manifest. This is the
   normal path. It is idempotent: a host that holds the root whole answers the first ask.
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

## As built in Tendriller

`server/src/shared-content.ts` holds the store and its records, and
`server/src/shared-content-http.ts` serves them.

- **Admission.** `runtime-release.json` lists the release's image roots as `osImages` and its
  kit content root as `kitContent` ([Kit content](#kit-content)). It also lists, as
  `osImageBuilds`, the roots of the builds the images' packages pin (`tool.builds`: the Python
  image's one-shot builds of the interpreter and every extension module, `osImageRoot` `builds`).
  They are lazy references outside every image's closure, so each is a root of its own: the fill
  sends them after their image, `BUILD_FILL_CONCURRENCY` (8) roots at once, each whole within the
  per-root caps (182 small roots, about 130 MiB for the Python image: about 870 calls one after
  another, so their time is the calls', not the bytes'). Each call is retried as any fill call is,
  logged with its root and attempt; a root that still fails fails alone, logged by root and listed
  as failed, and the others go on. The fill logs one line with the builds filled and failed, the
  nodes and bytes sent and the time taken. `--wait` waits for them like any admitted root, and a
  device fetches a build only when a run takes it. A wasm-os that names no builds adds none. A root it lists is
  admitted the first time it is asked about or uploaded to.
- **Records,** all under `shared/` in `FILES`:
  - `roots/v3/<root>`: the root's state (`filling`, `complete` or `collecting`), the day it was
    admitted and the day it was last served;
  - `packs/v3/<pack>`: one upload call's nodes, as the call's frames;
  - `batches/v3/<root>/<batch>`: the nodes one call took for the root, each with its pack, offset,
    stored length and links;
  - `index/v3/<root>`: a complete root's whole graph in the same entries, written once; reads
    look nodes up here (cached per isolate);
  - `refs/v1/<root>/<tid>`: pages whose binding names the root.
- **Upload,** `POST /_tendril/shared/roots/<root>` (`put_shared_content`):
  - The body is frames: a 32-byte hash, a big-endian u32 length, then the node's body
    (`encodeCasBody`), at most 1,024 nodes and 32 MiB a call, and at most 32 MiB of canonical
    bytes as the bodies inflate (`SHARED_CALL_PLAIN_BYTES`, read from the frames' headers before
    anything is inflated): the bound on what one call costs to inflate and hash.
  - A node the root holds already is skipped by its hash, before it is inflated. A frame's
    compression need not be the same from one fill to the next: nodes are named and skipped by
    the hash of their canonical bytes.
  - A node is taken only if the root waits for it (it is the root, or a node the root holds, or
    one taken earlier in the call, links it), and only if its body inflates (one node at a time,
    at most 2 MiB, nothing kept but its links) to canonical bytes that hash to its name.
  - A node another complete image holds is recorded pointing into that image's pack: neither
    sent nor stored again. Each walk lists the published indexes once and loads cold indexes
    eight at a time. Only an index containing a requested node needs a live root state check.
    A root marked for collection cannot lend its nodes, even if its index is cached.
  - A call that takes every node it sent, in order, stores its body as the pack, without a
    second copy. The fill sends 8 MiB a call (and at most 32 MiB of canonical bytes,
    `FILL_PLAIN_BYTES`), four at once, so calls sharing one Worker isolate hold about 32 MiB
    together.
  - A call's storage work does not grow with its nodes: one pack and one batch record written,
    the root's batch records listed (and read once per isolate). A 64-node call does 9 storage
    operations (server/test/shared-content.public.test.ts holds it to 10).
  - The answer lists what was stored, what was refused and what the root still lacks: a walk of
    the root's graph in memory over its batch records, naming at most 4,096 nodes. `?advance=0`
    skips the walk, for calls in flight at once. An empty body only asks.
  - The root is complete when the walk reaches no missing node; its index is written then.
- **Probe.** `GET /_tendril/shared/roots/<root>` returns `{ admitted, state }`.
- **Serving.**
  - `GET /_tendril/shared/cas/<hash>` returns a node's stored body to anyone, this host's devices
    or another host's pages, edge-cached and immutable. The reader inflates it (`decodeCasBody`)
    and checks it against the hash it asked for.
  - A page's log service reads a content answer's nodes in batches (Chronolog
    `getTransferBodies` through the shared store's `getMany`, `readSharedNodes`). The nodes of a
    batch are read by pack, in runs by offset: one ranged read for each run, merging across gaps
    of at most 64 KiB (`SHARED_RANGE_GAP_BYTES`), each read at most 2 MiB
    (`SHARED_RANGE_MAX_BYTES`, an answer's byte budget). An answer of about 160 nodes takes at most
    three reads (server/test/shared-content-reads.public.test.ts). The answer carries each body as
    stored, and Chronolog checks every node against its hash as it reads it. A cold isolate reads
    the records and indexes of its roots 8 at a time (`SHARED_ROOT_LOAD_PARALLEL`), not one root
    after another.
  - It is limited per requester address (`SHARED_RATE`, 3,000 a minute).
  - It answers 404 for a node of no live root, including one being collected, so the reader
    asks a peer.
- **Retention.** The 15-minute cron runs `sweepSharedRoots`. It never collects a root the current
  release lists. A root it collects is marked first (no longer served); an hour later its packs
  are deleted, except one another root's nodes point into, then its records. A marked root the
  release lists again is held again at once if no pack was deleted yet, otherwise collected to
  the end and filled again. It sweeps the v3 records only: frames at rest began on fresh storage
  (storage 23), so there are no v2 records to collect or migrate.
- **Pages.** Every page's log service reads through to the store (`sharedContentSource(env)` in
  `openStatelessLogHost`), so `getContent` serves a held image's nodes and `holdsContent` names
  a held root, and nothing of the image is stored under the page. When a page's bindings change,
  the roots its bindings name as `config.osImage` (and the host holds) are recorded under
  `refs/v1/`, and released when it stops naming them or is deleted.
- **Setup** (`docs/tutorial/shared/helpers/shared-os-image.mjs`, called by
  `provisionDeclarativeSandbox` with `context.host`): `GET /api/agent/pages/<id>/shared-images`
  lists the release's roots and what the host holds of each. A device whose image the release
  admits sends the nodes the host lacks (`POST .../shared-images/<root>`, JSON, 64 a call, any
  agent of the page) and names the root; a device without the image package names a root the host
  holds whole; otherwise the OS pins its image in the page as before.
- **Release and deploy.** `scripts/build.mjs` writes the roots of the installed image (base and
  `wasm-eh-v1` profiles, cached in `.cache/os-images.json` under a digest of the installed packages' files and the builder's code, so a package swapped in place is hashed again) as `osImages`.
  After each deploy, `scripts/fill-shared-images.mjs <service>` fills the host. It asks first
  and hashes the checkout's image only when a root is lacking, so a filled host costs a few
  requests. Local hosts fill themselves the same way, in the background once they are ready
  (`npm run dev`, `npm run dev:host`); the bench and Desktop e2e fill before their first page.
  A setup on a device without the image picks the held root whose own `exceptions` matches the
  profile the OS asks for (read from the root node alone), and waits at most five minutes for a
  host still receiving it. A host that was never filled refuses a Desktop set up on a device without the image
  package (`OS_IMAGE_UNAVAILABLE`, naming the fill command). `npm run bench:desktop-create` records the bytes each new
  Desktop page sends.
- **Known race.** If one image is filled while another that shares nodes with it is collected,
  a shared node can be deleted under the filling image. A reader then misses the node at the
  host and takes it from a peer. Both are rare, operator-paced events.

## Kit content

A Desktop's setup also installs the kit's own content: the WASI tools (`js`, `jq`, `rg`, `fd`,
`tree-sitter`, `wasm-tools`, `wcc` and its `lib.zip`), the page builder (`tendril-build`) and
the interactive apps' programs (`pi`). Every page installed the same 3.3 MB of it into its own
log (4.8 MB sent). The host now keeps it like an image:

- **Release.** `docs/tutorial/shared/helpers/kit-content.mjs` `kitContentRoot` puts every module
  of the installed `@chronolog/wasm-os-tools` (each `.wasm`, each `.lib.zip` as a tree) and every
  program of `@chronolog/wasm-os-apps` exactly as a setup puts them, under one root node.
  `scripts/build.mjs` writes it as `kitContent` beside `osImages` (cached with them). The host
  admits it like an image (`releaseSharedRoots`), and the deploy fill sends it first: it hashes
  in seconds.
- **Setup.** Each part goes through `putUnlessHostHolds`: the device puts the part in a scratch
  store, asks the page's log host `holdsContent` for its hash, and stores it in the page only if
  the host does not hold it whole. The package node (with its name and description), descriptors
  and bindings stay the page's own. With a host that holds both roots, a Desktop's setup sends
  131 KB of content (scripts/test/desktop-os-image.test.mjs).
- **Reads.** A device runs a tool from the host's copy: the page's log service reads through to
  the store as for an image.
- **Retention.** A page's log names content under the kit root without a binding that says so, so
  the host records the reference when the page's log asks for content under a kit root
  (`holdsWhole` for the page): the record is `kind: 'kit'`, and the page refers to the root
  under `refs/v1/` until it is deleted. A retired kit root is collected only when no page refers
  to it.

## Publication files

Every Desktop published the same 46 MB of built files (61 MB of base64 requests): the template's
games and media, its bundles and the kit's runtime. The host keeps one copy of each
(`server/src/shared-files.ts`):

- **Store.** R2 holds a file once under `shared/files/v1/<sha256>`, written only after its bytes
  hash to the name. Pages stored their files under `t/<page>/files/<sha256>` before; a read falls
  back to that copy.
- **Probe first.** `POST …/log/assets { have }` takes, for each file the page lacks, the host's
  copy when its caller may take it unsent, as storing it would: the page's `stored_files` row
  (counted against the page's and its account's storage as before, and collected with its
  versions) and a reference in D1 `shared_file_refs` (migration `0036_shared_files.sql`). It
  answers the rest as missing. `{ assets }` stores the rest the same way.
- **No probe of private pages.** A caller (`acct:<account>`, or `agent:<agent>` for an agent no
  account claimed) takes unsent only a file it can already read by construction (migration
  `0037_shared_file_principals.sql`): a **public** one, which a release anyone may read published
  (the log opens the page's reads, the branch reads as the page does, screening does not restrict
  it; never unset), or one a **reference of its own** holds, which keeps the copy alive whatever
  other pages do. Any other file is missing whether the host holds it or not, checked in the same
  D1 statement that takes the reference. Its upload writes the bytes either way (the same steps,
  the same bytes checked against the hash), so it tells nothing either; the host still keeps one
  copy, and only that upload's bandwidth is spent. A page's read keeps its own edge-cache entry
  (`cacheScope`), as when each page kept its own copy; only an open publication's is shared by
  hash. So a second Desktop of the same account, or one whose files an open page (an open
  Desktop, an official template page) released, sends none of them; another account's first
  Desktop on a host where no open page released them sends them once.
- **The official Desktop page** makes the template's files public on every host: the operator
  publishes it open (`scripts/publish-official-templates.mjs`, `template-desktop`, `--access read`,
  from the checkout's whole template, which the kit ships without its game payloads) after the
  fill. The bench does the same in the same order (fill, the template page, then Desktops of
  `--accounts` accounts, private by default) and fails when a Desktop after the template page sends
  more than `--max-page-bytes`.
- **The same template builds the same files** however a page is made: a page build mounts its
  source at `page/` (the page folder, or an instance's template folder), so the official page (an
  instance, `page new --template`) and a `setup.mjs` page (a copy) produce the same chunk names
  and bytes, since esbuild's chunk names hash the virtual paths. Before this, an instance mounted
  its template at `templates/<id>/`, and 1.2 MB of identical chunks differed by name only.
- **The OS image and kit store** answers only for the roots a release admits and the nodes under
  them, all public by construction; a page log's content probes (`putContent`, `holdsContent`)
  answer from that log's own store and that public store, never another page's.
- **References.** D1 orders a page taking a reference against the last page letting go: a
  reference is taken only of a copy not being deleted (`shared_files.state`), and a copy is marked
  for deletion only while no page refers to it. A page lets go when it deletes a file (its
  versions are pruned, or it is purged or deleted); the copy is deleted with its last reference.
  The 15-minute cron's `sweepSharedFiles` finishes a deletion that stopped and deletes a copy no
  page refers to an hour after it was written.
- **Forks** take the source's copy without copying bytes.
