const el = id => document.getElementById(id);
const status = el('status');
el('team').value = new URLSearchParams(location.hash.slice(1)).get('team') || '';
history.replaceState(null, '', '/');
async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json',
    Authorization: 'Bearer ' + el('code').value.trim() }, body: JSON.stringify(body) });
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  return result;
}
function show(state) {
  const { step, team, owner, account, origin, home, registered, directory, logs } = state;
  el('connect').hidden = step !== 'connect';
  el('ownerStep').hidden = step !== 'owner';
  el('review').hidden = !logs;
  document.querySelectorAll('li').forEach((item, i) => item.classList.toggle('active', i <= ['connect','owner','authorize','done'].indexOf(step)));
  if (step === 'owner') {
    el('who').textContent = '@' + team + ' · ' + home + ' · Approval service ' + origin + ' · GitHub ' + owner + ' as ' + account;
    el('directory').textContent = directory;
    el('registered').hidden = !registered;
    el('passkey').hidden = registered;
    if (!registered) el('passkey').href = origin + '/#setup=' + new URL(el('link').value.trim()).hash.slice(1);
    el('link').value = '';
  }
  if (logs) {
    el('passkey').removeAttribute('href');
    el('account').textContent = '@' + team + ' · Signed in to GitHub as ' + account;
    el('protection').textContent = state.unprotected?.length
      ? 'Allow only ' + account + ' to update currently unprotected main branches (' + state.unprotected.join(', ') + '). Limit unrestricted release environments to main.'
      : 'Limit unrestricted release environments to main. Keep existing main protections.';
    el('projects').replaceChildren(...['tendriller','chronolog','chronolog-os'].map((product, i) => {
      const row = document.createElement('article');
      const badge = document.createElement('span');
      badge.textContent = step === 'done' ? 'Enabled' : 'Verified';
      const code = document.createElement('code');
      code.textContent = logs[i];
      row.append(badge, owner + '/' + product, code);
      return row;
    }));
    if (step === 'done') {
      el('heading').textContent = 'Automated releases enabled';
      el('grant').hidden = true;
      el('finish').hidden = false;
      el('code').value = '';
    }
  }
}
show({ step: 'connect' });
for (const action of ['inspect', 'create', 'authorize']) {
  el(action).onclick = async () => {
    const button = el(action);
    button.disabled = true;
    document.querySelector('progress').hidden = false;
    status.textContent = 'Checking setup…';
    const timer = setInterval(async () => {
      const state = await post('/status', {}).catch(() => null);
      if (button.disabled && state?.busy && state.progress) status.textContent = state.progress;
    }, 500);
    try {
      const result = await post('/setup', action === 'inspect'
        ? { action, owner: el('owner').value.trim(), team: el('team').value.trim(), link: el('link').value.trim() }
        : { action, protect: el('protect').checked, confirm: el(action === 'create' ? 'confirm' : 'backup').checked });
      show(result);
      status.textContent = '';
    } catch (error) { status.textContent = error.message; }
    finally { clearInterval(timer); button.disabled = false; document.querySelector('progress').hidden = true; }
  };
}
