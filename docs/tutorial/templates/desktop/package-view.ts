import { submitStep, validStep, type StepDisplay, type StepPoint, type StepSession, type StepWindow } from './step-program.ts';
import { cardText, loadPackage, packageCard, type InstalledPackage, type PackageFiles } from './portable-apps.ts';
import type { record as recordSharedPoints } from './shared-points.ts';
import type { rebasePlan } from '@tendriller/kit/helpers/interaction';

export type { StepPoint };
/** A window running a portable package; `launcher` opened it. */
export type PackageWindow = StepWindow & { pkg: InstalledPackage & { bytes: number }; launcher?: string };
export type PackageBranch = ReturnType<typeof recordSharedPoints>;

/** What `compute.compare`, or a step submitted after the window moved, says about two orders. */
export interface Orders {
  applied?: boolean;
  ordered?: boolean;
  total?: number;
  unavailable?: string | null;
  /** The profile's reason to hold it. */
  review?: Omit<ReturnType<typeof rebasePlan>, 'reason'> & { reason?: string };
  predicted?: boolean;
}

/** The rest of a report that ran. */
export interface Ran extends Orders {
  labels?: string[];
  forward: { exact: string };
  reverse: { exact: string };
  cost: number;
  total: number;
  compared: number;
  exact?: boolean;
  equal: string[];
  counterexample?: string;
  checked?: number;
  plan?: { reason?: string };
}

export interface MountPackageOptions {
  win: PackageWindow;
  session: StepSession & { identity: { publicKey: string } };
  os: PackageFiles;
  tabId: string;
  processStorage?: { viewId?: string; storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; persistent?: boolean } | null;
  canWrite: () => unknown;
  allowOrdered?: () => unknown;
  record: (win: PackageWindow) => PackageBranch;
  saves: { load(branch: PackageBranch, point: StepPoint): Promise<Uint8Array> };
  /** Resolves to the fork's window id. */
  fork: (source: { id: string; point: string }) => Promise<string>;
  opening?: unknown;
  visible?: boolean;
}

export function mountPackage(
  body: HTMLElement,
  { win, session, os, tabId, processStorage, canWrite, allowOrdered, record, saves, fork, opening, visible = true }: MountPackageOptions,
) {
  const root = document.createElement('section');
  root.className = 'portable-view';
  root.innerHTML = `<header><strong></strong><span></span><details class="pkg-card"><summary>What this app can do here</summary></details></header><main><canvas hidden></canvas><div class="pkg-empty-cta" hidden></div></main>
    <div class="pkg-actions"></div><footer></footer><aside hidden class="pkg-comparison" aria-live="polite"></aside><small role="status"></small>`;
  body.replaceChildren(root);
  const el = (s: string) => root.querySelector(s) as HTMLElement,
    canvas = el('canvas') as HTMLCanvasElement & { __ctx?: CanvasRenderingContext2D | null },
    emptyCta = el('.pkg-empty-cta'),
    note = el('small');
  const self = (session.identity as { id?: string; publicKey: string }).id ?? session.identity.publicKey;
  let app: StepDisplay | undefined;
  let bytes: Uint8Array | null | undefined;
  let busy: Promise<unknown> | null | undefined;
  let current = win,
    branch = record(win),
    loading = false,
    closed = false,
    generation = 0;
  // A package window's points are all steps
  const head = () => branch.entries.at(-1) as StepPoint | undefined;
  // The commutation profile inside this window's pinned package. Without
  // readable package bytes, Desktop compares orders live as before.
  let known: Promise<{ profile: unknown; profileBuild: string | null } | null> | undefined;
  const profile = () => (known ??= loadPackage(os, win.pkg).then(
    (pkg) => ({ profile: pkg.profile, profileBuild: pkg.profileBuild }), () => null));
  // The card reads, hashes and compiles the package: only when someone opens it (or acts)
  let carded = false;
  el('.pkg-card').addEventListener('toggle', () => {
    if (carded || !(el('.pkg-card') as HTMLDetailsElement).open) return;
    carded = true;
    void profile().then((pkg) => {
      if (closed) return;
      const lines = cardText(packageCard(pkg ?? { profile: null, profileBuild: null })).split('\n');
      el('.pkg-card').append(...lines.map((text) => Object.assign(document.createElement('div'), { textContent: text })));
    });
  });
  // Lazy by default: a hidden window reads no frame; it reads the head when shown again
  let shown = visible, stale = false;
  const showHead = () => {
    if (shown) { stale = false; void loadImage(); } else stale = true;
  };
  const report = (e: unknown) => {
    if (!closed) note.textContent = e instanceof Error ? e.message : String(e);
  };
  function button(parent: HTMLElement, label: string, action: () => unknown, key: string, disabled = false) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.dataset.pkg = key;
    b.disabled = disabled;
    b.onclick = () => void run(action);
    parent.append(b);
  }
  function run(action: () => unknown) {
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
  let signature: string | undefined;
  function render() {
    if (closed) return;
    const bar = el('footer'),
      actions = el('.pkg-actions');
    const blocked = !!busy || loading || !canWrite();
    // Focusing a shared window synchronously refreshes it on pointerdown.
    // Keep the original click target alive across that unrelated refresh.
    const key = JSON.stringify([branch.head, loading, blocked, !!bytes]);
    if (signature === key) return;
    signature = key;
    el('strong').textContent = win.pkg.title + ' · ' + win.build.slice(0, 8);
    el('span').textContent = head()?.digest.slice(0, 8) ?? 'Not started';
    if (head()?.execution) {
      const receipt = head()?.execution as { author: string; descriptor: string; usage: { wasmOps: number } };
      root.dataset.executor = receipt.author;
      el('span').textContent += ' · ' + receipt.usage.wasmOps.toLocaleString() + ' Wasm ops';
      el('span').title = 'WASI derivation · ' + receipt.descriptor + ' · submitted by ' + receipt.author;
    }
    root.dataset.digest = head()?.digest ?? '';
    bar.replaceChildren();
    actions.replaceChildren();
    if (head()?.action?.rebasedFrom) el('span').textContent += ' · rebased';
    if (!head()) {
      button(actions, 'Start', () => act([0, 0, 0]), 'start', blocked);
      emptyCta.hidden = false;
      emptyCta.replaceChildren();
      const ctaBtn = document.createElement('button');
      ctaBtn.type = 'button';
      ctaBtn.className = 'primary';
      ctaBtn.textContent = busy ? 'Rendering initial frame…' : `▶ Start ${win.pkg.title}`;
      ctaBtn.disabled = blocked || !!busy;
      ctaBtn.onclick = () => void run(() => act([0, 0, 0]));
      emptyCta.append(ctaBtn);
      if (!busy && note.textContent) {
        const problem = document.createElement('span');
        problem.textContent = note.textContent;
        emptyCta.append(problem);
      }
    } else {
      emptyCta.hidden = true;
      emptyCta.replaceChildren();
      if (app) {
        app.buttons.forEach((label, i) =>
          button(actions, label, () => act([i + 1, 0, 0]), 'action-' + i, blocked)
        );
      }
    }
    const previous = branch.entries.at(-2);
    const currentHead = head();
    if (currentHead?.action?.command && (!currentHead.parent || previous?.id === currentHead.parent))
      button(bar, 'Verify action', verify, 'verify', !!busy || loading);
    if (currentHead?.action?.command && branch.entries.at(-3) && previous?.action?.command)
      button(bar, 'Compare orders', inspect, 'compare', !!busy || loading);
    if (currentHead) button(bar, 'Fork', () => fork({ id: win.id, point: currentHead.id }), 'fork', blocked);
    if (currentHead && !bytes && !loading) button(bar, 'Retry load', () => loadImage(), 'reload');
  }
  const panel = el('.pkg-comparison');
  const draftKey = JSON.stringify(['held-step', processStorage?.viewId, win.id, win.build, self]);
  function compare(input: unknown) {
    return session.extensions.call('compute.compare', [input]) as Promise<Ran>;
  }
  function line(text: string) {
    const row = document.createElement('div');
    row.textContent = text;
    panel.append(row);
  }
  function dismiss() {
    delete panel.dataset.match;
    processStorage?.storage.removeItem(draftKey);
    panel.hidden = true;
    panel.replaceChildren();
  }
  function showOrders(result: Orders | null | undefined, proposal: { base: string; args: unknown } | null = null) {
    panel.hidden = false;
    panel.replaceChildren();
    const [a, b] = (result as Partial<Ran> | null | undefined)?.labels ?? [];
    const ran = result as Ran;
    if (result?.ordered) {
      panel.dataset.match = 'ordered';
      line('High trust · Applied after ' + result.total + ' intervening edits. Order may affect the result.');
    } else if (result?.review) {
      // The profile settled this pair before any local run.
      const { pair, index, total, counterexample } = result.review;
      panel.dataset.match = 'different';
      line('Order changes the result · from the package profile');
      line(pair?.[0] + ' and ' + pair?.[1] + ' never commute · intervening edit ' + ((index as number) + 1) + ' of ' + total);
      if (counterexample?.follow?.length)
        line('The sampled difference appeared after ' + counterexample.follow.length + ' more inputs');
    } else if (result?.predicted) {
      panel.dataset.match = 'exact';
      line(ran.plan?.reason === 'identical' ? (result.applied ? 'Merged · ' : '') + 'The same input in either order'
        : (result.applied ? 'Merged · ' : '') + 'The package profile says these inputs commute');
      line(b + ' at the new head   ' + ran.forward.exact.slice(0, 10));
      line(ran.cost.toLocaleString() + ' Wasm ops · no order comparison across ' + result.total + ' edits');
    } else if (result) {
      panel.dataset.match = ran.exact ? 'exact' : 'different';
      line(ran.exact ? (result.applied ? 'Merged · both orders agree' : 'Same checkpoint in both orders')
        : ran.equal.includes('visual') ? 'Same image · hidden state differs' : 'Order changes the result');
      line(a + ' → ' + b + '   ' + ran.forward.exact.slice(0, 10));
      line(b + ' → ' + a + '   ' + ran.reverse.exact.slice(0, 10));
      if (ran.counterexample) line('First difference after “' + ran.counterexample + '”');
      else if (ran.checked) line(ran.checked + ' follow-up actions matched the shared observations.');
      line(ran.cost.toLocaleString() + ' Wasm ops · checked ' + ran.compared + ' of ' + result.total + ' edits');
    } else {
      panel.dataset.match = 'unavailable';
      line('An earlier edit needs a separate branch.');
    }
    if (proposal) {
      const base = branch.entries.find(entry => entry.id === proposal.base);
      const [code = 0, x = 0, y = 0] = proposal.args as number[];
      const label = code === -1 ? 'Tap ' + x + ', ' + y : (base as StepPoint | undefined)?.action.display.buttons[code - 1] ?? 'Input';
      line(label + ' was held back. Replay it in a separate shared window from the original point.');
      try {
        processStorage?.storage.setItem(draftKey, JSON.stringify(proposal));
        if (!processStorage?.persistent) line('Only available while this window is open.');
      } catch { line('Browser storage unavailable. Keep this window open.'); }
      button(panel, 'Keep on fork', async () => {
        if (!canWrite()) throw Error('Writer access is required.');
        const id = await fork({ id: win.id, point: proposal.base });
        const view = await session.readView();
        try {
          const child = (await view.query('wm', { query: 'wm', arguments: {} }) as { windows: Record<string, PackageWindow | undefined> }).windows[id];
          if (child?.points.length !== 1 || child.points[0]?.parent !== proposal.base || child.build !== win.build)
            throw Error('The fork has moved. Your input is still held here.');
          const retry = await submitStep(session, child, tabId, proposal.args, { live: () => !closed && canWrite() });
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
    if (base && validStep(base as StepPoint, held.args)) showOrders(null, held);
    else if (held) report(Error('The held input needs a checkpoint outside this window’s retained history.'));
  } catch { report(Error('The held input could not be recovered.')); }
  async function inspect() {
    if (!panel.hidden && panel.querySelector('[data-pkg="keep"]')) throw Error('Resolve the held input first.');
    // Offered only after two steps
    const point = head();
    const base = branch.entries.at(-3) as StepPoint | undefined;
    if (!point || !base) return;
    note.textContent = 'Running both orders on disposable copies…';
    const result = await compare({
      id: win.id, build: win.build,
      base: base.id, head: point.id,
    });
    if (closed) return;
    if (point.id !== head()?.id) throw Error('The window changed. Try the new pair.');
    note.textContent = '';
    showOrders(result);
  }
  async function verify() {
    const point = head();
    if (!point) return;
    const result = await session.extensions.call('compute.audit', [{ id: win.id, point: point.id }]) as { digest: string };
    if (!closed && point.id === branch.head && result.digest === point.digest)
      note.textContent =
        'Verified · ' + result.digest.slice(0, 12) + ' · state and pixels match · fuel matches';
  }
  async function act(args: number[]) {
    if (!canWrite() || loading) return;
    const base = branch.head;
    if (!panel.hidden && panel.querySelector('[data-pkg="keep"]'))
      throw Error('Keep or discard your held input before adding another.');
    const result = await submitStep(session, current, tabId, args, { compare, allowOrdered, profile, live: () => !closed && canWrite() });
    if (result && !closed) {
      showOrders(result.unavailable ? null : result, result.applied ? null : { base: base as string, args });
      if (result.unavailable) line(result.unavailable as string);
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
      if (!ctx) throw Error('Canvas context unavailable.');
      ctx.putImageData(
        new ImageData(
          new Uint8ClampedArray(result.buffer as ArrayBuffer, result.byteOffset + stateBytes, width * height * 4),
          width,
          height,
        ),
        0,
        0,
      );
      canvas.hidden = false;
      bytes = result;
    } catch (e) {
      if (gen === generation) report(e);
    } finally {
      if (!closed && gen === generation) {
        loading = false;
        render();
      }
    }
  }
  function update(w: PackageWindow) {
    current = w;
    const next = record(w);
    if (next.head !== branch.head) {
      branch = next;
      if (!panel.querySelector('[data-pkg="keep"]')) panel.hidden = true;
      note.textContent = '';
      showHead();
    }
    render();
  }
  render();
  if (head()) showHead();
  else if (opening || (current.launcher === self && canWrite())) void run(() => act([0, 0, 0]));
  return {
    update,
    visibility(value: boolean) {
      shown = value;
      if (shown && stale) showHead();
    },
    flush: () => busy || Promise.resolve(),
    destroy() {
      closed = true;
    },
  };
}
