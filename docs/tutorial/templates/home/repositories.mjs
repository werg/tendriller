import { createSourceRepo } from '@tendriller/core/source';

const node = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text, ...props });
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
    function receive(event) {
      if (event.origin !== origin || event.source !== child || event.data?.type !== 'tendril.merge' || event.data.message !== review.message) return;
      stop();
      resolve(event.data);
    }
    window.addEventListener('message', receive);
  });
}

export async function renderRepositories(root, session) {
  const card = node('section', '', { className: 'ds-card' });
  const result = node('p', '', { role: 'status' });
  const select = node('select', '');
  const actions = node('div', '');
  const input = (label, placeholder) => {
    const field = node('input', '', { placeholder, autocomplete: 'off' });
    const row = node('label', label + ' ');
    row.append(field);
    actions.append(row, node('br', ''));
    return field;
  };
  const button = (text, run) => {
    const btn = node('button', text, { type: 'button', className: 'ds-btn' });
    btn.onclick = async () => {
      btn.disabled = true;
      select.disabled = true;
      result.textContent = 'Working…';
      try { await run(); } catch (e) { result.textContent = e.message; }
      finally { btn.disabled = false; select.disabled = false; }
    };
    actions.append(btn);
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
      actions.append(node('p', 'Protection pins this device and the approval server for main. Other branches remain writable. Plan recovery before enabling this permanent setting.'));
      const key = input('Server public key', 'ML-DSA-65 public key in hex');
      button('Protect main with this device and passkey', async () => {
        if (!/^[a-f0-9]{3904}$/u.test(key.value.trim())) throw Error('Enter the full server public key.');
        if (!window.confirm('Require this device and server to merge into main for ' + topic + '? This cannot be undone here.')) { result.textContent = ''; return; }
        await repo.protectMain({ mode: 'dual', server: key.value.trim() });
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
    const from = node('select', '');
    const row = node('label', ' Proposal ');
    row.append(from);
    actions.append(row);
    let cursor;
    do {
      const page = await repo.refs({ prefix: 'refs/heads/', cursor });
      for (const { name } of page.refs) if (name !== 'refs/heads/main') from.append(node('option', name.slice(11), { value: name }));
      cursor = page.cursor;
    } while (cursor);
    if (!from.value) { result.textContent = 'Push a proposal branch with Git, then refresh.'; return; }
    const origin = input('Approval origin', 'https://approve.example.org');
    const details = node('pre', '');
    details.style.whiteSpace = 'pre-wrap';
    details.style.overflowWrap = 'anywhere';
    let review;
    button('Review changes', async () => {
      approve.disabled = true;
      const proposal = await repo.mergeReview(from.value);
      const commit = await repo.getCommit(proposal.head);
      const files = proposal.base ? await repo.diff(proposal.base, proposal.head, { limit: 100 })
        : await repo.tree(proposal.head, { limit: 100 });
      const paths = (files.changes ?? files.files).map(f => (f.status ?? 'added') + '  ' + f.path);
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
      const receipt = await confirmation(origin.value.trim(), review);
      await repo.mergeMain(review, receipt);
      await load();
      result.textContent = 'Merge accepted for ' + review.head + '. Publication is separate.';
    });
    from.onchange = () => { approve.disabled = true; details.textContent = ''; };
    approve.disabled = true;
  }
  try {
    for (const topic of await createSourceRepo(session).repositories()) select.append(node('option', topic));
    select.onchange = () => load().catch(e => { result.textContent = e.message; });
    await load();
  } catch (e) { result.textContent = e.message; }
}
