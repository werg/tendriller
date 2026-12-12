import { deviceEvidence, joinEvidence, packEvidence, unpackEvidence } from '@tendriller/kit/helpers/interaction';
import { submitStep, stepLearning, validStep } from './step-program.mjs';
import { executionDriver } from '@tendriller/kit/helpers/execution-provider';

export function mountPackage(
  body,
  { win, session, tabId, processStorage, canWrite, allowOrdered, admin, command, record, saves, fork, onPoint, opening }
) {
  const root = document.createElement('section');
  root.className = 'portable-view';
  root.innerHTML = `<header><strong></strong><span></span></header><main><canvas hidden></canvas><div class="pkg-empty-cta" hidden></div></main>
    <div class="pkg-actions"></div><footer></footer><aside hidden class="pkg-comparison" aria-live="polite"></aside><small role="status"></small>`;
  body.replaceChildren(root);
  const el = (s) => root.querySelector(s),
    canvas = el('canvas'),
    emptyCta = el('.pkg-empty-cta'),
    note = el('small');
  const self = session.identity.publicKey;
  const mine = (p) => p?.author === self && p.client === tabId;
  let current = win,
    branch = record(win),
    app,
    bytes,
    loading = false,
    busy,
    closed = false,
    generation = 0,
    offered = false;
  const head = () => branch.entries.at(-1);
  const report = (e) => {
    if (!closed) note.textContent = e.message || String(e);
  };
  const owner = () => admin() || current.launcher === self;
  const fence = () => ({ id: win.id, build: win.build, client: tabId, epoch: current.execution.epoch });
  function button(parent, label, action, key, disabled = false) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.dataset.pkg = key;
    b.disabled = disabled;
    b.onclick = () => void run(action);
    parent.append(b);
  }
  function run(action) {
    if (busy || closed) return;
    note.textContent = '';
    busy = Promise.resolve()
      .then(action)
      .catch(report)
      .finally(() => {
        busy = null;
        render();
      });
    render();
    return busy;
  }
  function provider(mode) {
    return async () => {
      const input = { ...fence(), mode };
      if (mode === 'offer') {
        offered = true;
      }
      try {
        await command('setProvider', input);
      } catch (error) {
        if (mode === 'offer') offered = false;
        throw error;
      }
    };
  }
  let signature;
  function render() {
    if (closed) return;
    const { runner, offer, pending } = current.execution;
    const bar = el('footer'),
      actions = el('.pkg-actions');
    const blocked = !!busy || loading || !canWrite();
    // Focusing a shared window synchronously refreshes it on pointerdown.
    // Keep the original click target alive across that unrelated refresh.
    const key = JSON.stringify([current.execution, branch.head, loading, blocked, !!bytes, owner()]);
    if (signature === key) return;
    signature = key;
    el('strong').textContent = win.pkg.title + ' · ' + win.build.slice(0, 8);
    el('span').textContent =
      (runner ? (mine(runner) ? 'Providing compute' : 'Peer execution') : 'Run on input') +
      (pending ? ' · waiting for result' : '') +
      (head() ? ' · ' + head().digest.slice(0, 8) : '');
    if (head()?.execution) {
      const receipt = head().execution;
      root.dataset.executor = receipt.author;
      el('span').textContent += ' · ' + receipt.usage.wasmOps.toLocaleString() + ' Wasm ops';
      el('span').title = 'WASI derivation · ' + receipt.descriptor + ' · submitted by ' + receipt.author;
    }
    root.dataset.digest = head()?.digest ?? '';
    root.dataset.provider = runner ? (mine(runner) ? 'self' : 'peer') : 'local';
    bar.replaceChildren();
    actions.replaceChildren();
    if (head()?.action?.rebasedFrom) el('span').textContent += ' · rebased';
    if (!head()) {
      button(actions, 'Start', () => act([0, 0, 0]), 'start', blocked || !!pending);
      emptyCta.hidden = false;
      emptyCta.replaceChildren();
      const ctaBtn = document.createElement('button');
      ctaBtn.type = 'button';
      ctaBtn.className = 'primary';
      ctaBtn.textContent = pending || busy ? 'Rendering initial frame…' : `▶ Start ${win.pkg.title}`;
      ctaBtn.disabled = blocked || !!pending || !!busy;
      ctaBtn.onclick = () => void run(() => act([0, 0, 0]));
      emptyCta.append(ctaBtn);
      if (!busy && !pending && note.textContent) {
        const problem = document.createElement('span');
        problem.textContent = note.textContent;
        emptyCta.append(problem);
      }
    } else {
      emptyCta.hidden = true;
      emptyCta.replaceChildren();
      if (app) {
        app.buttons.forEach((label, i) =>
          button(actions, label, () => act([i + 1, 0, 0]), 'action-' + i, blocked || !!pending)
        );
      }
    }
    if (!runner && owner())
      button(
        bar,
        'Copy provider target',
        async () => {
          await navigator.clipboard.writeText(win.id + '@' + win.build);
          note.textContent =
            'Copied window and build. A signed-in agent can offer compute using CHRONOLOG_PROVIDER.';
        },
        'target'
      );
    if (!runner && !offer) button(bar, 'Offer this device', provider('offer'), 'offer', blocked);
    if (offer) {
      const hint = document.createElement('span');
      hint.textContent = mine(offer)
        ? 'Offered · waiting for owner'
        : 'Offer · ' + offer.author.slice(0, 12) + ' / ' + offer.client;
      bar.append(hint);
      if (owner()) button(bar, 'Accept provider', provider('accept'), 'accept', blocked);
    }
    if ((offer || runner) && (mine(offer) || mine(runner) || owner()))
      button(bar, runner ? 'Return to local' : 'Withdraw offer', provider('release'), 'release', blocked);
    if (pending && (owner() || mine(runner) || pending.author === self))
      button(bar, 'Cancel request', provider('cancel'), 'cancel', !!busy);
    const previous = branch.entries.at(-2);
    if (head()?.action?.command && (!head().parent || previous?.id === head().parent))
      button(bar, 'Verify action', verify, 'verify', !!busy || loading);
    if (head()?.action?.command && branch.entries.at(-3) && previous?.action?.command)
      button(bar, 'Compare orders', inspect, 'compare', !!busy || loading);
    if (head()) button(bar, 'Evidence', evidencePanel, 'evidence', !!busy || loading);
    if (head()) button(bar, 'Fork', () => fork({ id: win.id, point: head().id }), 'fork', blocked);
    if (head() && !bytes && !loading) button(bar, 'Retry load', () => loadImage(), 'reload');
  }
  const panel = el('.pkg-comparison');
  const draftKey = JSON.stringify(['held-step', processStorage?.viewId, win.id, win.build, self]);
  function scope() {
    return { build:win.build, descriptor:head().execution.descriptor, controls:head().action.display.buttons.length };
  }
  const { read:localBook, remember } = deviceEvidence({storage:processStorage?.storage,principal:self});
  async function compare(input) {
    const result = await session.extensions.call('compute.compare',[input.args ? {...input,local:localBook(scope())} : input]);
    if (result) await remember(result.learned);
    return result;
  }
  const learning = stepLearning({session, client:tabId, author:self, compare,
    live:()=>!closed && canWrite(), onError:error=>report(Error('Background comparison: '+error.message))});
  function line(text) {
    const row = document.createElement('div');
    row.textContent = text;
    panel.append(row);
  }
  let evidenceGeneration = 0;
  async function evidencePanel() {
    if (panel.querySelector('[data-pkg="keep"]')) throw Error('Resolve the held input first.');
    const ticket = ++evidenceGeneration;
    panel.dataset.match = 'evidence';
    const s = scope(), view = await session.readView();
    let room;
    try { room = await view.query('wm',{query:'experience', arguments:{id:win.id}}); }
    finally { view.release(); }
    if (closed || ticket !== evidenceGeneration || panel.dataset.match !== 'evidence') return;
    const combined = joinEvidence(s,room,localBook(s));
    panel.hidden = false;
    panel.replaceChildren();
    line(room.rows.length + (room.rows.length === 1 ? ' shared pair · ' : ' shared pairs · ') + combined.rows.length + ' known here');
    line('Patterns guide replay. Every merge runs again. Files include control numbers and outcomes, including private trials. Import stays on this device.');
    const label = n => n === -1 ? 'Tap' : head().action.display.buttons[n-1];
    for (const [a,b,mask,path] of combined.rows)
      line(label(a)+' × '+label(b)+' · '+['','agreed','differed','mixed'][mask]+
        (path.length ? ' · revealed by '+path.map(label).join(' → ') : ''));
    button(panel,'Export patterns',async () => {
      const data = await packEvidence(s,combined);
      const link = document.createElement('a');
      link.download = 'controls-'+data.digest+'.json';
      link.href = URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    },'export-evidence');
    const file = document.createElement('input');
    file.type = 'file';
    file.accept = '.json';
    file.hidden = true;
    file.onchange = () => void run(async () => {
      const selected = file.files[0];
      if (!selected) return;
      if (selected.size > 32768) throw Error('Evidence file too large.');
      const book = await unpackEvidence(s,await selected.text());
      if (closed) return;
      await remember(book);
      await evidencePanel();
      note.textContent = 'Imported '+book.rows.length+' patterns on this device.';
    });
    panel.append(file);
    button(panel,'Import patterns',()=>file.click(),'import-evidence');
    button(panel,'Close',dismiss,'hide-comparison');
  }
  function dismiss() {
    delete panel.dataset.match;
    processStorage?.storage.removeItem(draftKey);
    panel.hidden = true;
    panel.replaceChildren();
  }
  function showOrders(result, proposal) {
    panel.hidden = false;
    panel.replaceChildren();
    const [a, b] = result?.labels ?? [];
    if (result?.ordered) {
      panel.dataset.match='ordered';
      line('High trust · Applied after '+result.total+' intervening edits. Order may affect the result.');
    } else if (result) {
      panel.dataset.match = result.exact ? 'exact' : 'different';
      line(result.exact ? (result.applied ? 'Merged · both orders agree' : 'Same checkpoint in both orders')
        : result.equal.includes('visual') ? 'Same image · hidden state differs' : 'Order changes the result');
      line(a + ' → ' + b + '   ' + result.forward.exact.slice(0, 10));
      line(b + ' → ' + a + '   ' + result.reverse.exact.slice(0, 10));
      if (result.counterexample) line('First difference after “' + result.counterexample + '”');
      else if (result.checked) line(result.checked + ' follow-up actions matched the shared observations.');
      line(result.cost.toLocaleString() + ' Wasm ops · checked ' + result.compared + ' of ' + result.total + ' edits · ' + result.patterns + ' shared pairs');
    } else {
      panel.dataset.match = 'unavailable';
      line('An earlier edit needs a separate branch.');
    }
    if (proposal) {
      const base = branch.entries.find(entry => entry.id === proposal.base);
      const [code,x,y] = proposal.args;
      const label = code === -1 ? 'Tap '+x+', '+y : base?.action.display.buttons[code-1] ?? 'Input';
      line(label + ' was held back. Replay it in a separate shared window from the original point.');
      try {
        processStorage?.storage.setItem(draftKey, JSON.stringify(proposal));
        if (!processStorage?.persistent) line('Only available while this window is open.');
      } catch { line('Browser storage unavailable. Keep this window open.'); }
      button(panel, 'Keep on fork', async () => {
        if (!canWrite()) throw Error('Writer access is required.');
        const id = await fork({id:win.id, point:proposal.base});
        const view = await session.readView();
        try {
          const child = (await view.query('wm', {query:'wm', arguments:{}})).windows[id];
          if (child?.points.length !== 1 || child.points[0].parent !== proposal.base || child.build !== win.build)
            throw Error('The fork has moved. Your input is still held here.');
          const retry = await submitStep(session, child, tabId, proposal.args,{live:()=>!closed && canWrite()});
          if (retry && !retry.applied) throw Error('The fork moved. Your original input is still held here.');
          dismiss();
        } finally { view.release(); }
      }, 'keep');
    }
    button(panel, proposal ? 'Discard input' : 'Close', dismiss, 'hide-comparison');
  }
  try {
    const held = JSON.parse(processStorage?.storage.getItem(draftKey) ?? 'null');
    const base = held && branch.entries.find(entry => entry.id === held.base);
    if (base && validStep(base,held.args)) showOrders(null, held);
    else if (held) report(Error('The held input needs a checkpoint outside this window’s retained history.'));
  } catch { report(Error('The held input could not be recovered.')); }
  async function inspect() {
    if (!panel.hidden && panel.querySelector('[data-pkg="keep"]')) throw Error('Resolve the held input first.');
    const point = head();
    note.textContent = 'Running both orders on disposable copies…';
    const result = await compare({
      id:win.id, build:win.build, epoch:current.execution.epoch,
      base:branch.entries.at(-3).id, head:point.id,
    });
    if (closed) return;
    if (point.id !== head()?.id) throw Error('The window changed. Try the new pair.');
    note.textContent = '';
    showOrders(result);
    if (await learning.share(win.id,result)) line('New comparison shared with the room.');
  }
  async function verify() {
    const point = head();
    const result = await session.extensions.call('compute.audit', [{ id: win.id, point: point.id }]);
    if (!closed && point.id === branch.head && result.digest === point.digest)
      note.textContent =
        'Verified · ' + result.digest.slice(0, 12) + ' · state and pixels match · fuel matches';
  }
  const driver = executionDriver({
    mine: (p) => offered && mine(p),
    dispatch: (snapshot, pending) => submitStep(session, snapshot, tabId, pending.args, {request:pending.id}),
    onError: report,
  });
  function drive() {
    driver.update(current, branch.head, !loading && (!branch.head || !!bytes));
  }
  async function act(args) {
    if (!canWrite() || loading || current.execution.pending) return;
    const input = { ...fence(), base: branch.head };
    if (!panel.hidden && panel.querySelector('[data-pkg="keep"]'))
      throw Error('Keep or discard your held input before adding another.');
    if (current.execution.runner)
      return command('requestExecution', { ...input, request: crypto.randomUUID(), args });
    const result = await submitStep(session, current, tabId, args, {compare,allowOrdered,live:() => !closed && canWrite()});
    if (result && !closed) {
      showOrders(result.unavailable ? null : result, result.applied ? null : {base:input.base,args});
      if (result.unavailable) line(result.unavailable);
    }
  }
  canvas.onclick = (e) => {
    if (!bytes || busy) return;
    const r = canvas.getBoundingClientRect();
    const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
    const x = Math.floor((e.clientX - r.left - r.width / 2) / scale + canvas.width / 2);
    const y = Math.floor((e.clientY - r.top - r.height / 2) / scale + canvas.height / 2);
    if (x >= 0 && y >= 0 && x < canvas.width && y < canvas.height) void run(() => act([-1, x, y]));
  };
  async function loadImage() {
    const gen = ++generation;
    loading = true;
    bytes = null;
    render();
    try {
      const point = head();
      if (!point) return;
      const result = await saves.load(branch, point);
      if (closed || gen !== generation) return;
      const { width, height, stateBytes, buttons } = point.action.display;
      if (
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width < 1 ||
        height < 1 ||
        !Number.isInteger(stateBytes) ||
        stateBytes < 0 ||
        result.length > 65536 ||
        result.length !== width * height * 4 + stateBytes ||
        !Array.isArray(buttons) ||
        buttons.length > 8 ||
        !buttons.every((b) => typeof b === 'string' && b.length <= 24)
      )
        throw Error('Invalid display.');
      app = { width, height, stateBytes, buttons };
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.__ctx ?? (canvas.__ctx = canvas.getContext('2d', { alpha: false, desynchronized: true }));
      ctx.putImageData(
        new ImageData(
          new Uint8ClampedArray(result.buffer, result.byteOffset + stateBytes, width * height * 4),
          width,
          height
        ),
        0,
        0
      );
      canvas.hidden = false;
      bytes = result;
    } catch (e) {
      if (gen === generation) report(e);
    } finally {
      if (!closed && gen === generation) {
        loading = false;
        drive();
        render();
      }
    }
  }
  function update(w) {
    const changed = w.experienceRevision !== current.experienceRevision;
    current = w;
    const next = record(w);
    if (!busy && !mine(w.execution.offer) && !mine(w.execution.runner)) offered = false;
    if (next.head !== branch.head) {
      branch = next;
      learning.update(w);
      if (!panel.querySelector('[data-pkg="keep"]')) panel.hidden = true;
      note.textContent = '';
      onPoint();
      void loadImage();
      if (panel.dataset.match === 'evidence') delete panel.dataset.match;
    } else if (changed && panel.dataset.match === 'evidence') {
      void evidencePanel().catch(report);
    }
    drive();
    render();
  }
  render();
  if (head()) void loadImage();
  else if (opening || (current.launcher === self && canWrite() && !current.execution.pending)) void run(() => act([0, 0, 0]));
  return {
    update,
    flush: () => busy || Promise.resolve(),
    destroy() {
      closed = true;
      learning.close();
      driver.close();
    },
    machinePoint() {
      const entry = head(),
        r = branch;
      if (!entry) return null;
      return {
        entry,
        count: r.entries.length,
        app: { id: win.appName },
        load: () => saves.load(r, entry),
        fork: () => fork({ id: win.id, point: entry.id }),
      };
    },
  };
}
