import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/** Reset-aware view of the independent `watch --events` consumer's JSON lines. The stream carries `status` lines (no events),
 * `snapshot` batches read from the current materialized projection, and `reset` markers: an earlier-authored operation
 * revised the projection, so the cursor restarts from null and the current events are re-delivered by the following
 * snapshots. Observed events therefore always mean "present in the current projection since the last reset"; a historical
 * event that the revised projection no longer contains is never counted as observed. No legacy line shape is accepted. */
export function createWatchConsumerView({ limit = 64 } = {}) {
  const batches = [];
  const settled = [];
  return {
    accept(line) {
      const value = typeof line === 'string' ? JSON.parse(line) : line;
      assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'The watch consumer emitted a non-object line');
      if (value.kind === 'status') return null;
      // The log's settled history only grows: each snapshot is the next page of settled commands
      if (value.kind !== 'snapshot') throw Error('PUBLICATION_CONSUMER_UNKNOWN_LINE_KIND');
      assert.ok(Array.isArray(value.events) && typeof value.cursor === 'string' && value.cursor.length > 0, 'A snapshot carries settled commands and an opaque cursor');
      if (batches.length >= limit) throw Error('PUBLICATION_CONSUMER_BATCH_LIMIT');
      settled.push(...value.events);
      batches.push(value);
      return value;
    },
    /** Whether a settled command carries `text` (a definition route's `arguments.text`, or the input's own). */
    observed: text => settled.some(command => (command.parts ?? []).some(part => (part.input?.arguments?.text ?? part.input?.text) === text)),
    get batches() { return batches; },
  };
}

// Run in the workspace: publish the page's built dist/ as it stands (no rebuild), through the
// running agent program's page owner, as `npm run deploy` does after its build.
const PUBLISHER = `import { publishWorkspacePage } from '@tendriller/tools/templates';
import { workspace } from '@tendriller/kit/local';
const selected = await workspace(), slug = process.argv[2];
console.log(JSON.stringify(await publishWorkspacePage(selected, slug, { context: await selected.pageContext(slug) })));
`;

/** While the resident agent program publishes releases through its page owner, an attached CLI
 * event consumer and the browser stay live, browser and native work continue, and a browser
 * holding its document switches to the new release only when asked. `pageDirectory` is the
 * page's built output (pages/<slug>/dist); `workspace` is the workspace root. */
export async function qualifyFirstAppPublication({ page, pageUrl, peer, expect, workspace, slug, pageDirectory, preload, cli, node }) {
  const args = ['--page', slug];
  const attached = async command => JSON.parse(await node([cli, ...args, ...command]));
  const publisherPath = join(workspace, 'qualification-publish.mjs');
  await writeFile(publisherPath, PUBLISHER);
  const publish = async () => JSON.parse(await node([publisherPath, slug]));
  const release = async () => (await attached(['publication'])).releases.main;
  const ownerBefore = await attached(['self']);
  const browserDevice = await page.locator('#public-key').inputValue();
  // The preceding scenario reloads the browser and restarts the agent: both sync with the log service again
  await peer.request('sync-wait');
  // A browser-first page's first code was the host's bootstrap release, from before its log existed:
  // its log may hold no release yet, and the first one published here takes over
  const releaseBefore = await release();
  assert.ok(releaseBefore === undefined || /^cas:sha256-[0-9a-f]{64}$/u.test(releaseBefore.treeRoot));
  const indexPath = join(pageDirectory, 'index.html');
  const proofPath = join(pageDirectory, 'resident-publication-proof.txt');
  const original = await readFile(indexPath, 'utf8');
  const firstHtml = original + '\n<!-- resident-owner-publication-one -->\n';
  const secondHtml = original + '\n<!-- resident-owner-publication-two -->\n';
  const proof = Buffer.from('attached-publication-proof\n' + 'p'.repeat(900_000));
  const proofHash = createHash('sha256').update(proof).digest('hex');
  const child = spawn(process.execPath, ['--import', preload, cli, ...args,
    'watch', '--events', '--topics', '["notes"]'], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
  const consumer = createWatchConsumerView(), batches = consumer.batches;
  let stderr = '', consumerFailure, consumerExit;
  const closed = new Promise(resolve => {
    child.once('error', error => { consumerFailure = error; });
    child.once('close', (code, signal) => { consumerExit = { code, signal }; resolve(consumerExit); });
  });
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-6_000); });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try { consumer.accept(line); }
    catch (error) { consumerFailure = error; child.kill('SIGTERM'); }
  });
  const alive = () => {
    if (consumerFailure) throw consumerFailure;
    assert.equal(consumerExit, undefined, 'The independent event consumer exited: ' + stderr);
  };
  const observed = text => consumer.observed(text);
  let result, primaryFailure, heldDocument;
  const cleanupErrors = [];
  try {
    await expect.poll(() => { alive(); return batches.length; }, { timeout: 30_000 }).toBeGreaterThan(0);
    heldDocument = await page.evaluate(() => {
      const publication = window.tendril.publication, releaseHold = publication.hold();
      let offUpdate = () => {};
      const state = { id: crypto.randomUUID(), released: false, versions: [] };
      const release = () => {
        if (state.released) return;
        state.released = true;
        window.removeEventListener('pagehide', release);
        offUpdate(); releaseHold();
      };
      state.release = release;
      window.__firstAppPublicationHold = state;
      window.addEventListener('pagehide', release, { once: true });
      offUpdate = publication.onUpdate(({ version }) => state.versions.push(version));
      return state.id;
    });
    await writeFile(indexPath, firstHtml);
    await writeFile(proofPath, proof);
    // Browser work while the agent publishes: neither waits for the other
    const browserText = 'Browser work while the resident owner publishes';
    const [first] = await Promise.all([publish(), (async () => {
      await page.locator('#note').fill(browserText);
      await page.locator('#submit').click();
      await expect(page.locator('#notes')).toContainText(browserText, { timeout: 30_000 });
    })()]);
    await expect.poll(() => { alive(); return observed(browserText); }, { timeout: 30_000 }).toBe(true);
    assert.match(first.treeRoot, /^cas:sha256-[0-9a-f]{64}$/u);
    assert.notEqual(first.treeRoot, releaseBefore?.treeRoot);
    const firstRelease = await release();
    assert.equal(firstRelease.treeRoot, first.treeRoot, 'The release settled on the page log before publish returned');
    assert.equal(firstRelease.author, principalOfSubject(deviceSubjectOf(ownerBefore.identity.publicKey)), 'The agent signed the release');
    assert.equal(firstRelease.files['resident-publication-proof.txt']?.size, proof.length);
    // The same bytes name the same release tree
    assert.equal((await publish()).treeRoot, first.treeRoot);

    await writeFile(indexPath, secondHtml);
    const second = await publish();
    assert.notEqual(second.treeRoot, first.treeRoot, 'Changed bytes name another release tree');
    assert.equal((await release()).treeRoot, second.treeRoot);
    assert.equal(new URL(pageUrl).origin, new URL(page.url()).origin,
      'Use the canonical browser origin; the loopback transport port is not an application origin.');
    const served = await page.evaluate(async pageUrl => {
      const selected = await fetch(pageUrl, { cache: 'no-store' });
      const selectedHtml = await selected.text();
      const proof = await fetch(new URL('resident-publication-proof.txt', selected.url), { cache: 'no-store' });
      const digest = await crypto.subtle.digest('SHA-256', await proof.arrayBuffer());
      return { status: selected.status, marker: selectedHtml.includes('resident-owner-publication-two'),
        proofStatus: proof.status, proofHash: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('') };
    }, pageUrl);
    assert.equal(served.status, 200); assert.equal(served.marker, true);
    assert.equal(served.proofStatus, 200); assert.equal(served.proofHash, proofHash);

    const nativeText = 'Native work after the publisher attachment disconnects';
    const native = await peer.request('command', { text: nativeText, operationId: 'resident-publication-after-disconnect' });
    assert.equal(native.outcome, 'accepted');
    await expect(page.locator('#notes')).toContainText(nativeText, { timeout: 30_000 });
    await expect.poll(() => { alive(); return observed(nativeText); }, { timeout: 30_000 }).toBe(true);
    assert.equal((await attached(['self'])).identity.publicKey, ownerBefore.identity.publicKey);
    await expect.poll(() => page.evaluate(() => window.__firstAppPublicationHold?.versions.length ?? 0),
      { timeout: 30_000 }).toBeGreaterThan(0);
    const held = await page.evaluate(() => ({ id: window.__firstAppPublicationHold.id,
      released: window.__firstAppPublicationHold.released, versions: window.__firstAppPublicationHold.versions,
      updateAvailable: window.tendril.publication.updateAvailable }));
    assert.equal(held.id, heldDocument, 'The explicitly held document must survive publication.');
    assert.equal(held.released, false); assert.equal(held.updateAvailable, true);
    assert.equal(await page.locator('#public-key').inputValue(), browserDevice);
    alive();
    const [, holdReleased] = await Promise.all([
      page.waitForEvent('domcontentloaded', { timeout: 30_000 }),
      page.evaluate(() => {
        const held = window.__firstAppPublicationHold;
        if (!held || held.released) throw Error('Publication hold must stay active until the explicit switch.');
        // update() marks switching before release() rechecks automatic safety.
        window.tendril.publication.update();
        held.release();
        return held.released;
      }),
    ]);
    assert.equal(holdReleased, true);
    assert.equal(await page.evaluate(() => {
      const comments = document.createTreeWalker(document, NodeFilter.SHOW_COMMENT);
      while (comments.nextNode()) if (comments.currentNode.textContent.trim() === 'resident-owner-publication-two') return true;
      return false;
    }), true, 'The explicit switch must load the selected document.');
    await expect(page.locator('#public-key')).toHaveValue(browserDevice, { timeout: 30_000 });
    await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });
    await expect(page.locator('#notes')).toContainText(nativeText, { timeout: 30_000 });
    alive();
    result = { passed: true, releases: [first.treeRoot, second.treeRoot], selectedRelease: second.treeRoot,
      stagedAssetBytes: proof.length, stagedAssetHash: proofHash, sameBytesSameTree: true, changedBytesNewTree: true,
      consumerProcessStayedAlive: true, consumerBatches: batches.length, browserCommandObserved: true,
      nativeCommandObservedAfterPublisherDetach: true,
      browserUpdatePolicy: { hold: 'public publication.hold()', observedVersions: held.versions,
        switch: 'explicit public publication.update()', holdReleased, selectedDocumentObserved: true, authenticatedSessionAfterUpdate: true } };
  } catch (error) {
    primaryFailure = error;
  } finally {
    const clean = async action => { try { await action(); } catch (error) { cleanupErrors.push(error); } };
    await clean(async () => {
      if (!page.isClosed()) await page.evaluate(() => window.__firstAppPublicationHold?.release());
    });
    await clean(async () => {
      let timer;
      try {
        if (!consumerExit) child.kill('SIGTERM');
        const exit = await Promise.race([closed, new Promise((_resolve, reject) => {
          timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Event consumer did not detach within five seconds.')); }, 5_000);
        })]);
        assert.deepEqual(exit, { code: 0, signal: null }, 'Event consumer must detach gracefully: ' + stderr);
      } finally { clearTimeout(timer); }
    });
    await clean(() => lines.close());
    await clean(() => writeFile(indexPath, original));
    await clean(() => rm(proofPath, { force: true }));
    await clean(() => rm(publisherPath, { force: true }));
  }
  const failures = [...(primaryFailure ? [primaryFailure] : []), ...cleanupErrors];
  if (failures.length) {
    throw failures.length === 1 ? failures[0] : new AggregateError(failures,
      (primaryFailure?.message ?? 'Publication cleanup failed') + '; additional cleanup failures',
      { cause: primaryFailure ?? failures[0] });
  }
  return result;
}
