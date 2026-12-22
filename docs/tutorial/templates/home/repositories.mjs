import { createSourceRepo } from '@tendriller/core/source';

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} text
 * @param {Partial<HTMLElementTagNameMap[K]> & { role?: string, autocomplete?: string }} [props]
 * @returns {HTMLElementTagNameMap[K]}
 */
const node = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text, ...props });
/** @typedef {Awaited<ReturnType<ReturnType<typeof createSourceRepo>['mergeReview']>>} MergeReview */
/** @param {string} origin @param {MergeReview} review @returns {Promise<Parameters<ReturnType<typeof createSourceRepo>['mergeMain']>[1]>} */
function confirmation(origin, review) {
  const url = new URL(origin);
  if (origin !== url.origin || origin === location.origin ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))) {
    throw Error('Enter the separate HTTPS approval origin pinned by your operator.');
  }
  url.hash = encodeURIComponent(JSON.stringify(review.body));
  const child = window.open(url.href, '_blank', 'popup,width=700,height=740');
  if (!child) throw Error('Allow the approval window and try again.');
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); window.removeEventListener('message', receive); };
    const timer = setTimeout(() => { stop(); reject(Error('Approval expired. Review the current heads again.')); }, 120000);
    /** @param {MessageEvent} event */
    function receive(event) {
      if (event.origin !== origin || event.source !== child || event.data?.type !== 'tendril.merge' || event.data.message !== review.message) return;
      stop();
      resolve(event.data);
    }
    window.addEventListener('message', receive);
  });
}

/** @param {HTMLElement} root @param {Parameters<typeof createSourceRepo>[0]} session */
export async function renderRepositories(root, session) {
  const card = node('section', '', { className: 'ds-card' });
  const result = node('p', '', { role: 'status' });
  const select = node('select', '');
  const actions = node('div', '');
  const input = (/** @type {string} */ label, /** @type {string} */ placeholder, /** @type {HTMLElement} */ container = actions) => {
    const field = node('input', '', { placeholder, autocomplete: 'off' });
    const row = node('label', label + ' ');
    row.append(field);
    container.append(row, node('br', ''));
    return field;
  };
  const button = (/** @type {string} */ text, /** @type {() => Promise<unknown>} */ run, /** @type {HTMLElement} */ container = actions) => {
    const btn = node('button', text, { type: 'button', className: 'ds-btn' });
    btn.onclick = async () => {
      btn.disabled = true;
      select.disabled = true;
      result.textContent = 'Working…';
      try { await run(); } catch (e) { result.textContent = /** @type {Error} */ (e).message; }
      finally { btn.disabled = false; select.disabled = false; }
    };
    container.append(btn);
    return btn;
  };
  const heading = node('label', 'Repository ');
  heading.append(select);
  card.append(node('h2', 'Review a proposed merge'), heading, actions, result);
  root.replaceChildren(card);
  async function load() {
    actions.replaceChildren();
    result.textContent = '';
    const topic = select.value;
    const repo = createSourceRepo(session, { topic });
    const info = await repo.repositoryInfo();
    const policy = await repo.mainApproval();
    if (topic !== select.value) return;
    const log = node('p', 'Log ' + info.logId);
    log.style.overflowWrap = 'anywhere';
    actions.append(log);
    if (!policy) {
      actions.append(node('p', 'Protection pins this device and the approval server for main. Other branches remain writable. Keep a second administrator enrolled. Generate a separate offline key with scripts/recovery-key.mjs. Never enter private keys here.'));
      const key = input('Server public key', 'ML-DSA-65 public key in hex');
      const backup = input('Offline recovery public key', 'ML-DSA-65 public key in hex');
      button('Protect main with this device and passkey', async () => {
        if (!/^[a-f0-9]{3904}$/u.test(key.value.trim())) throw Error('Enter the full server public key.');
        if (!/^[a-f0-9]{3904}$/u.test(backup.value.trim())) throw Error('Enter the offline recovery public key.');
        if (!window.confirm('Require this device and server to merge into main for ' + topic + '? This cannot be undone here.')) { result.textContent = ''; return; }
        await repo.protectMain({ mode: 'dual', server: key.value.trim(), recovery: backup.value.trim() });
        await load();
      });
      return;
    }
    if (!info.sealed) {
      actions.append(node('p', 'Main is protected. Administrators can still replace the repository program. Sealing permanently prevents that, including routine upgrades.'));
      button('Seal repository program', async () => {
        if (!window.confirm('Permanently freeze the reducer on ' + topic + '?')) { result.textContent = ''; return; }
        await repo.sealProgram(policy.server);
        await load();
      });
    }
    const recoveryPanel = node('details', '');
    recoveryPanel.append(node('summary', 'Recover or rotate keys'), node('p',
      'This device must already be an administrator. Recovery replaces the merging device, server and offline key. It leaves branches and seals unchanged.'));
    actions.append(recoveryPanel);
    const service = input('Server public key to keep or replace', 'Full public key', recoveryPanel);
    service.value = policy.server;
    const backup = input('New offline recovery public key', 'Full public key', recoveryPanel);
    const proposed = () => ({ server: service.value.trim(), recovery: backup.value.trim() });
    const requestDetails = node('pre', '');
    requestDetails.style.whiteSpace = 'pre-wrap';
    requestDetails.style.overflowWrap = 'anywhere';
    recoveryPanel.append(requestDetails);
    let digest = /** @type {string | undefined} */ (undefined);
    button('Download recovery request', async () => {
      const request = await repo.recoveryReview(proposed());
      digest = request.message;
      requestDetails.textContent = JSON.stringify(request, null, 2);
      const url = URL.createObjectURL(new Blob([requestDetails.textContent], { type: 'application/json' }));
      node('a', '', { download: 'recovery.json', href: url }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      result.textContent = 'Check all fingerprints independently on the offline device before signing.';
    }, recoveryPanel);
    const proof = input('Offline signature', 'Signature only', recoveryPanel);
    button('Apply recovery', async () => {
      const keys = proposed();
      const request = await repo.recoveryReview(keys);
      if (request.message !== digest) throw Error('Download and sign the current request first.');
      if (!window.confirm('Rotate keys on ' + topic + ' and invalidate pending merge approvals?')) { result.textContent = ''; return; }
      await repo.recoverMain({ ...keys, signature: proof.value.trim() });
      await load();
      result.textContent = 'Recovery accepted locally. Verify finality before retiring the old keys.';
    }, recoveryPanel);
    const from = node('select', '');
    const row = node('label', ' Proposal ');
    row.append(from);
    actions.append(row);
    let cursor = /** @type {string | undefined} */ (undefined);
    do {
      const page = await repo.refs({ prefix: 'refs/heads/', cursor });
      for (const { name } of page.refs) if (name !== 'refs/heads/main') from.append(node('option', name.slice(11), { value: name }));
      cursor = page.cursor ?? undefined;
    } while (cursor);
    if (!from.value) { result.textContent = 'Push a proposal branch with Git, then refresh.'; return; }
    const origin = input('Approval origin', 'https://approve.example.org');
    const details = node('pre', '');
    details.style.whiteSpace = 'pre-wrap';
    details.style.overflowWrap = 'anywhere';
    let review = /** @type {MergeReview | undefined} */ (undefined);
    button('Review changes', async () => {
      approve.disabled = true;
      const proposal = await repo.mergeReview(from.value);
      const commit = await repo.getCommit(proposal.head);
      if (!commit) throw Error('The proposed commit is not on this device yet. Review again.');
      const files = proposal.base ? await repo.diff(proposal.base, proposal.head, { limit: 100 })
        : await repo.tree(proposal.head, { limit: 100 });
      const paths = ('changes' in files ? files.changes : files.files).map(f => (('status' in f && f.status) || 'added') + '  ' + f.path);
      if (files.cursor) paths.push('More files omitted. Review the full diff with Git.');
      if (from.value !== proposal.from) throw Error('Branch changed. Review again.');
      review = proposal;
      details.textContent = [proposal.from + ' → main', 'Current  ' + (proposal.base ?? 'empty'), 'Proposed  ' + proposal.head,
        'Tree  ' + proposal.treeHash, 'Review  ' + proposal.message, 'Files  ' + commit.files, 'Bytes  ' + commit.bytes, '', ...paths].join('\n');
      result.textContent = 'Compare these values with the independent approval window.';
      approve.disabled = false;
    });
    actions.append(details);
    const approve = button('Confirm merge', async () => {
      const receipt = await confirmation(origin.value.trim(), /** @type {MergeReview} */ (review));
      await repo.mergeMain(/** @type {MergeReview} */ (review), receipt);
      await load();
      result.textContent = 'Merge accepted for ' + review?.head + '. Publication is separate.';
    });
    from.onchange = () => { approve.disabled = true; details.textContent = ''; };
    approve.disabled = true;
  }
  try {
    for (const topic of await createSourceRepo(session).repositories()) select.append(node('option', topic));
    select.onchange = () => load().catch((/** @type {Error} */ e) => { result.textContent = e.message; });
    await load();
  } catch (e) { result.textContent = /** @type {Error} */ (e).message; }
}
