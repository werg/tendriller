import { formatRouteHash, parseRouteHash } from '@tendriller/kit/helpers/router';
import { tilePath } from './app-actions.ts';
import { desktopLinkPath } from './desktop-links.ts';
import type { SaveEntry } from './app-saves.ts';

const bytes = (n: number): string => n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
const names: Record<string, string> = {matched:'Replay matched', exact:'Edit matched', pending:'Checking…', saved:'Checkpoint',
  fallback:'Checkpoint only', attested:'Signed · not replayed'};
const signer = (point: JournalEntry | undefined): string | null =>
  typeof point?.author === 'string' && point.author ? point.author.replace(/^acct:/u, '').slice(0, 24) : null;

/** A saved point as the history lists it. */
export type JournalEntry = SaveEntry & { author?: unknown };

interface Probe {
  observed?: unknown;
  result?: string;
  error?: string;
}

export function mountJournal(
  panel: HTMLElement,
  app: { id?: string },
  seek: (index: number) => unknown,
  play: () => unknown,
  verify: (index: number) => unknown = () => {},
) {
  const panelBody = panel.querySelector('.local-main') as HTMLElement; // in the app window's markup
  const sidebar = document.createElement('aside');
  sidebar.className = 'action-journal';
  sidebar.setAttribute('aria-label','Interaction history');
  sidebar.innerHTML = `
    <div class="journal-head"><b>Interaction history</b><button aria-label="Hide interaction history">×</button></div>
    <div class="journal-stats"><strong></strong><span></span></div>
    <div class="journal-steps"></div>
    <div class="journal-facts">
      <strong></strong><code></code><p></p>
      <div class="journal-sizes"><span></span><span></span></div>
      <details><summary>What does a match prove?</summary>
        <p>After input settles, the app reports what matters. A replay match compares that result. For standard controls, Desktop tries recent inputs on two disposable copies. Fifteen, the other puzzles and NetHack also have dedicated follow-up checks. An edit match means we rebuilt identical project bytes.</p>
        <p>A step someone else took arrives as their signed checkpoint. This browser shows it without running the step again. Verify replays it here from its parent and compares the result.</p>
        <p>The checks cover the reported state and the listed actions. Shared windows keep checkpoints in the workspace. Private windows keep them in this browser.</p>
      </details>
    </div>
    <div class="journal-controls">
      <button class="journal-link" hidden title="Copy a link containing only tile numbers">Copy replay link</button>
      <button class="journal-verify" data-step="verify" hidden title="Replay this step on this device and compare its result">Verify</button>
      <button class="journal-play" data-step="play">▶ Replay this path</button>
    </div>`;
  panelBody.append(sidebar);
  const el = (selector: string): PageElement => sidebar.querySelector(selector) as PageElement; // in the markup above
  const toggle = panel.querySelector('[data-step=history]') as HTMLElement; // in the app window's markup
  const list = el('.journal-steps');
  let open = app.id === 'fifteen';
  let preference = false;
  function show(): void {
    const visible = open && (preference || panelBody.clientWidth >= 710);
    sidebar.hidden = !visible;
    toggle.setAttribute('aria-expanded', String(visible));
    panelBody.classList.toggle('show-journal', visible);
  }
  toggle.onclick = () => { preference = true; open = Boolean(sidebar.hidden); show(); };
  el('.journal-head button').onclick = () => { preference = true; open = false; show(); };
  el('.journal-play').onclick = play;
  let shownIndex = -1;
  el('.journal-verify').onclick = () => verify(shownIndex);
  const observer = new ResizeObserver(show);
  observer.observe(panelBody);
  show();

  const link = el('.journal-link');
  let signature: string | undefined;
  let url: string | undefined;
  link.onclick = async () => {
    const copied = url as string; // the button shows only with a link
    try {
      await navigator.clipboard.writeText(copied);
      if (url === copied) link.textContent = 'Copied ✓';
    } catch { prompt('Copy this puzzle replay link', copied); }
  };
  return {
    destroy: () => observer.disconnect(),
    render(entries: JournalEntry[], index: number, locked: boolean, playing: boolean): void {
      const entry = entries[index], action = entry?.action;
      const tiles = app.id === 'fifteen' && tilePath(entries,index);
      link.hidden = !tiles || playing;
      link.disabled = locked;
      if (tiles) {
        // The replay link (desktop-links.mjs) on this page and confidential branch
        const next = new URL(location.pathname, location.origin);
        const { branch } = parseRouteHash(location.hash, { defaultPath: '/' });
        next.hash = formatRouteHash(desktopLinkPath({ kind: 'replay', moves: tiles as number[] }), { branch, defaultPath: '/' });
        if (next.href !== url) link.textContent = 'Copy replay link';
        url = next.href;
      }
      shownIndex = index;
      const check = el('.journal-verify');
      check.hidden = action?.verdict !== 'attested' || playing;
      check.disabled = locked;
      const button = el('.journal-play');
      button.disabled = !playing && (locked || !entry?.parent || !entries.some(e => e.id === entry.parent));
      button.textContent = playing ? '■ Stop playback' : '▶ Replay this path';
      const key = [entries.at(-1)?.id,index, ...entries.map(e => e.action?.verdict)].join('|');
      if (key !== signature) {
        signature = key;
        const path = new Set<string>();
        for (let point: JournalEntry | undefined = entry; point && !path.has(point.id); point = entries.find(e => e.id === point!.parent)) path.add(point.id);
        const nodes = entries.map((point,i) => {
          const line = document.createElement('button');
          const a = point.action;
          line.className = 'journal-line';
          line.setAttribute('aria-current', String(index === i));
          line.classList.toggle('off-path', !path.has(point.id));
          line.dataset.verdict = a?.verdict || 'saved';
          const n = document.createElement('span'), name = document.createElement('b'), state = document.createElement('small');
          n.textContent = String(i+1).padStart(2,'0');
          name.textContent = a?.summary || point.label;
          const parent = entries.findIndex(e => e.id === point.parent);
          state.textContent = (parent >= 0 && parent !== i-1 ? '↳ From ' + (parent+1) + ' · ' : '') +
            (names[a?.verdict ?? ''] || 'Checkpoint') + (a?.size ? ' · ' + bytes(a.size) : '');
          line.append(n, name, state);
          line.onclick = () => {
            if (panelBody.clientWidth < 710) { open = false; preference = true; show(); }
            seek(i);
          };
          return line;
        });
        list.replaceChildren(...nodes);
        const selected = nodes[index];
        if (selected) list.scrollTop = selected.offsetTop - list.clientHeight + selected.offsetHeight + 8;
      }
      for (const line of list.children as HTMLCollectionOf<HTMLButtonElement>) line.disabled = locked || playing;
      el('.journal-stats strong').textContent = String(entries.length);
      el('.journal-stats span').textContent = entries.length === 1 ? 'saved point' : 'saved points';
      el('.journal-facts strong').textContent = action?.scope || 'Local checkpoints';
      const code = el('code');
      code.hidden = !action?.command;
      code.textContent = action?.command?.[0] === 'fields' ?
        (action.command[1] as [string, string[]][]).map(([op,path]) => op + ' ' + path.join('.')).join(' · ').slice(0,120) :
        action?.kind === 'edit' ? 'Saved data · splice at ' + (action.command as unknown[])[1] :
        JSON.stringify(action?.command ?? '').slice(0,120);
      const message = ({
        matched:'A fresh copy reached the same observed result.',
        pending:'Trying this action in a separate copy…',
        exact:'The edit rebuilt identical saved bytes.',
        fallback:'No confirmed match. The full checkpoint is available.',
        saved:'Choose a step to rewind it. Fork keeps both versions.',
        attested:(signer(entry) ? 'Signed by ' + signer(entry) + '. ' : 'Signed. ') +
          'This device shows the saved checkpoint and did not run the step. Verify replays it here.',
      } as Record<string, string>)[action?.verdict || 'saved'];
      const sizes = el('.journal-sizes');
      sizes.hidden = !entry;
      if (entry) {
        (sizes.firstElementChild as Element).textContent = action?.size && action.verdict !== 'fallback'
          ? (action.kind === 'edit' ? 'Edit ' : 'Action ') + bytes(action.size) : '';
        (sizes.lastElementChild as Element).textContent = 'Save ' + bytes(entry.size);
      }
      const evidence = action?.evidence as { checks?: unknown; mismatch?: { label?: string; replay?: Probe; checkpoint?: Probe } } | undefined;
      const checks = Array.isArray(evidence?.checks) && evidence.checks.filter((label: unknown): label is string => typeof label === 'string');
      const result = (probe: Probe | undefined): string => typeof probe?.observed === 'string' ? probe.result + ' ' + probe.observed.slice(0,8) :
        probe?.error || probe?.result || 'Unavailable';
      const mismatch = evidence?.mismatch;
      const probes = mismatch?.label ? ' First difference · ' + mismatch.label + '. Replay · ' + result(mismatch.replay) +
        '. Checkpoint · ' + result(mismatch.checkpoint) + '.' : checks && checks.length ? ' Successor checks · ' + checks.join(' · ') + '.' : '';
      el('.journal-facts p').textContent = entry ? message + probes : 'Your first saved action will appear here.';
    },
  };
}
