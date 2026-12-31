// Drop-in video call UI for Tendriller pages, on the shared design system (`./design.ts`):
// - A lobby that shows who is already here, remembers your name, and lets you choose to start muted or camera-off.
// - A calm call: tiles that never blink (each person's tile is kept and updated in place), avatars when a camera is
//   off, a speaking ring, and honest pills for every agent (transcript only / audio requested / listening).
// - A side panel with live per-person captions and, when the page's domain has `callNoteAdd`, shared notes,
//   decisions and action items (any caption line can become one in a click).
// - Plain guidance when a direct link cannot be made, when the call moved to the page's SFU (or the
//   SFU stopped), and when a full mesh made this device join with audio only.
// Who may join is the page's admission (invites, approvals and removals in the shared devices view,
// `helpers/devices-view.ts`), not the call: everyone admitted to the page can join.
import type { MountFacetsOptions, MountedFacets } from '@tendriller/core/contract';
import {
  createMediaRoom,
  type CallUtterance,
  type CreateMediaRoomOptions,
  type MediaRoomSnapshot,
  type RoomParticipant,
  type RoomSession,
} from '../media/call-room.ts';
import { adoptDesign, el, icon, avatar, toast, whatsThis, copyButton, mountSmartInput, localSuggestions, timeAgo } from './design.ts';
import { useStyle } from './foundation.ts';

export type MediaRoom = ReturnType<typeof createMediaRoom>;
export type MediaRoomOptions = CreateMediaRoomOptions;
export type Snapshot = Readonly<MediaRoomSnapshot>;
export type { RoomParticipant };
/** The page session a call runs on; notes and saved captions need its `query` and `command`. */
export interface CallSession extends RoomSession {
  query?(name: string, input: unknown): unknown;
  command?(name: string, input: unknown): Promise<unknown>;
}
export type NoteKind = 'note' | 'decision' | 'action';
/** A shared note as `callState.notes` holds it. */
export interface CallNote {
  id: string;
  author: string;
  kind: NoteKind;
  text: string;
  atMs: number;
}
export interface CallView {
  element: HTMLElement;
  update(snapshot: Snapshot): void;
  destroy(): void;
}

export interface MountCallRoomOptions {
  runtime?: Window['tendril'];
  session?: CallSession;
  attachment?: MediaRoomOptions['attachment'];
  container?: Element | null;
  callId?: string;
  title?: string;
  transcription?: MediaRoomOptions['transcription'];
  persistTranscript?: boolean;
  agentAudio?: MediaRoomOptions['agentAudio'];
  allowSyntheticGesture?: boolean;
  stage?: boolean | MountFacetsOptions;
  notes?: boolean | 'auto';
  loadVoice?: MediaRoomOptions['loadVoice'];
}

const STYLES = `
.tr-call{display:grid;gap:14px;color:var(--ds-ink);min-width:0}
.tr-call *{min-width:0}
.tr-call-bar{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between}
.tr-call-bar h2{margin:0;font-size:1.05rem;display:flex;align-items:center;gap:.5rem}
.tr-call-bar .tr-count{font-size:.82rem;font-weight:600;color:var(--ds-muted)}
.tr-call-pills{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.tr-pill{font-size:.78rem;font-weight:600;padding:4px 10px;border-radius:999px;background:var(--ds-surface-2);border:1px solid var(--ds-line);color:var(--ds-ink);display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.tr-pill::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor;opacity:.55}
.tr-pill.audio{background:color-mix(in srgb,var(--ds-warn) 14%,var(--ds-surface));border-color:color-mix(in srgb,var(--ds-warn) 45%,var(--ds-line))}
.tr-pill.saving{background:color-mix(in srgb,var(--ds-danger) 12%,var(--ds-surface));border-color:color-mix(in srgb,var(--ds-danger) 40%,var(--ds-line))}
.tr-pill.saving::before{opacity:1;background:var(--ds-danger);animation:tr-pulse 1.6s ease-in-out infinite}
.tr-pill.warn{background:color-mix(in srgb,var(--ds-warn) 10%,var(--ds-surface))}
.tr-pill.live{background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));border-color:color-mix(in srgb,var(--ds-accent) 35%,var(--ds-line))}
@keyframes tr-pulse{50%{opacity:.25}}
@media(prefers-reduced-motion:reduce){.tr-pill.saving::before{animation:none}}
.tr-notices{display:grid;gap:8px}.tr-notices:empty{display:none}
.tr-toast{padding:10px 14px;border-radius:14px;background:var(--ds-surface);border:1px solid var(--ds-line);display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between;font-size:.9rem;box-shadow:var(--ds-shadow-1)}
.tr-toast[data-tone=warn]{border-color:color-mix(in srgb,var(--ds-warn) 40%,var(--ds-line));background:color-mix(in srgb,var(--ds-warn) 8%,var(--ds-surface))}
.tr-toast[data-tone=ask]{border-color:color-mix(in srgb,var(--ds-accent) 40%,var(--ds-line));background:color-mix(in srgb,var(--ds-accent) 7%,var(--ds-surface))}
.tr-toast>span{flex:1 1 18rem;display:flex;gap:.55rem;align-items:flex-start}
.tr-toast .tr-acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.tr-call-main{display:grid;grid-template-columns:minmax(0,1fr) minmax(17rem,22rem);gap:14px;align-items:start}
@media(max-width:860px){.tr-call-main{grid-template-columns:1fr}}
.tr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:10px}
.tr-grid[data-count="1"]{grid-template-columns:1fr}
.tr-tile{position:relative;background:#121a1d;border-radius:18px;overflow:hidden;aspect-ratio:16/10;outline:3px solid transparent;outline-offset:-3px;transition:outline-color .15s}
.tr-tile.speaking{outline-color:#34d399}
.tr-tile video{width:100%;height:100%;object-fit:cover;display:block}
.tr-tile.mirror video{transform:scaleX(-1)}
.tr-tile .tr-face{position:absolute;inset:0;display:grid;place-items:center;background:radial-gradient(circle at 50% 40%,hsl(var(--h,160) 30% 26%),#121a1d 70%)}
.tr-tile .tr-face .ds-avatar{width:clamp(3.5rem,22%,6rem);height:auto;aspect-ratio:1;font-size:clamp(1.2rem,4vw,2rem)}
.tr-tile:not(.no-video) .tr-face{display:none}
.tr-tile .tr-tag{position:absolute;left:10px;bottom:10px;right:10px;display:flex;align-items:center;gap:6px;pointer-events:none}
.tr-tile-label{background:rgba(10,16,18,.72);color:#fff;font-size:.8rem;font-weight:600;padding:4px 10px;border-radius:999px;backdrop-filter:blur(6px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tr-tile .tr-muted{display:none;width:26px;height:26px;border-radius:50%;place-items:center;background:rgba(220,38,38,.9);color:#fff}
.tr-tile.muted .tr-muted{display:grid}
.tr-panel{border:1px solid var(--ds-line);border-radius:18px;background:var(--ds-surface);display:grid;grid-template-rows:auto auto auto;overflow:hidden}
.tr-panel .tr-feed{min-height:12rem;max-height:26rem}
@media(max-width:860px){.tr-panel .tr-feed{min-height:5rem;max-height:18rem}}
.tr-panel-head{padding:8px 10px;border-bottom:1px solid var(--ds-line);display:flex;gap:6px;justify-content:space-between;align-items:center}
.tr-tabs{display:flex;gap:4px}
.tr-tab{padding:6px 12px;border-radius:999px;border:0;background:transparent;color:var(--ds-muted);font:inherit;font-size:.86rem;font-weight:650;cursor:pointer;display:inline-flex;gap:6px;align-items:center}
.tr-tab:hover{color:var(--ds-ink);background:var(--ds-surface-2)}
.tr-tab[aria-selected="true"]{background:var(--ds-ink);color:var(--ds-surface)}
.tr-tab .n{font-size:.72rem;opacity:.75}
.tr-feed{overflow-y:auto;padding:10px 12px;display:grid;gap:10px;align-content:start;font-size:.9rem;overscroll-behavior:contain}
.tr-utt{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;align-items:start;position:relative}
.tr-utt .ds-avatar{grid-row:1/3;margin-top:2px}
.tr-utt-meta{font-size:.76rem;color:var(--ds-muted);display:flex;gap:6px;align-items:center}
.tr-utt-meta b{color:var(--ds-ink);font-weight:650}
.tr-utt-text{overflow-wrap:anywhere;line-height:1.45}
.tr-utt .tr-pin{position:absolute;right:0;top:-2px;opacity:0;transition:opacity .12s}
.tr-utt:hover .tr-pin,.tr-utt:focus-within .tr-pin{opacity:1}
@media(hover:none){.tr-utt .tr-pin{opacity:.8}}
.tr-empty{display:grid;justify-items:center;gap:6px;text-align:center;color:var(--ds-muted);padding:1.5rem .75rem;font-size:.88rem}
.tr-empty .tr-big{font-size:1.8rem}
.tr-panel-foot{border-top:1px solid var(--ds-line);padding:8px 10px;display:flex;gap:8px;align-items:center;justify-content:space-between;font-size:.8rem;color:var(--ds-muted)}
.tr-notes{display:grid;gap:8px;align-content:start}
.tr-note{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;padding:8px 10px;border-radius:12px;background:var(--ds-surface-2);border:1px solid var(--ds-line)}
.tr-note .k{grid-row:1/3;font-size:1.05rem;line-height:1.3}
.tr-note .t{overflow-wrap:anywhere}.tr-note .m{font-size:.74rem;color:var(--ds-muted)}
.tr-note[data-kind=decision]{border-color:color-mix(in srgb,var(--ds-accent) 35%,var(--ds-line))}
.tr-note[data-kind=action]{border-color:color-mix(in srgb,var(--ds-warn) 40%,var(--ds-line))}
.tr-compose{display:grid;gap:6px;padding:8px 10px;border-top:1px solid var(--ds-line)}
.tr-compose .ds-field{margin:0}
.tr-kinds{display:flex;gap:4px;flex-wrap:wrap}
.tr-kind{padding:4px 10px;border-radius:999px;border:1px solid var(--ds-line);background:var(--ds-surface);color:var(--ds-ink);font:inherit;font-size:.8rem;cursor:pointer}
.tr-kind[aria-pressed="true"]{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent)}
.tr-controls{position:sticky;bottom:max(10px,env(safe-area-inset-bottom,0px));z-index:5;display:flex;gap:10px;justify-content:center;align-items:center;margin:0 auto;padding:8px 12px;width:max-content;max-width:100%;flex-wrap:wrap;background:color-mix(in srgb,var(--ds-surface) 88%,transparent);backdrop-filter:blur(14px);border:1px solid var(--ds-line);border-radius:999px;box-shadow:0 10px 30px -18px rgba(0,0,0,.45)}
.tr-ctl{display:grid;justify-items:center;gap:3px;border:0;background:transparent;color:var(--ds-ink);font:inherit;font-size:.72rem;font-weight:600;cursor:pointer;padding:0 4px;min-width:3.6rem}
.tr-ctl .ring{display:grid;place-items:center;width:46px;height:46px;border-radius:50%;background:var(--ds-surface-2);border:1px solid var(--ds-line);transition:background .12s,transform .08s}
.tr-ctl:hover .ring{background:color-mix(in srgb,var(--ds-ink) 8%,var(--ds-surface-2))}
.tr-ctl:active .ring{transform:scale(.95)}
.tr-ctl:focus-visible{outline:none}.tr-ctl:focus-visible .ring{outline:3px solid var(--ds-focus);outline-offset:2px}
.tr-ctl .ring .ds-icon{width:1.35rem;height:1.35rem}
.tr-ctl.toggle[aria-pressed="false"] .ring{background:#dc2626;border-color:#dc2626;color:#fff}
.tr-ctl.on .ring{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent)}
.tr-ctl.danger .ring{background:#dc2626;border-color:#dc2626;color:#fff;width:58px;border-radius:999px}
.tr-ctl.danger:hover .ring{background:#b91c1c}
.tr-ctl .lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media(min-width:600px){.tr-ctl .lbl{position:static;width:auto;height:auto;clip-path:none}}
.tr-lobby{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:clamp(16px,3vw,32px);align-items:center;max-width:62rem;margin:0 auto;padding:clamp(14px,3vw,28px);border:1px solid var(--ds-line);border-radius:24px;background:var(--ds-surface);box-shadow:var(--ds-shadow-2)}
@media(max-width:760px){.tr-lobby{grid-template-columns:1fr}}
.tr-lobby .tr-tile{aspect-ratio:4/3}
.tr-lobby .tr-preview-ctl{position:absolute;left:0;right:0;bottom:12px;display:flex;justify-content:center;gap:10px}
.tr-lobby .tr-preview-ctl .tr-ctl{color:#fff}.tr-lobby .tr-preview-ctl .tr-ctl .ring{background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.25);backdrop-filter:blur(8px)}
.tr-lobby .tr-preview-ctl .tr-ctl.toggle[aria-pressed="false"] .ring{background:#dc2626;border-color:#dc2626}
.tr-lobby .tr-check{position:absolute;top:12px;right:12px}
.tr-side{display:grid;gap:14px;align-content:center}
.tr-side h2{margin:0;font-size:clamp(1.35rem,3vw,1.75rem);letter-spacing:-.01em}
.tr-here{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:.88rem;color:var(--ds-muted)}
.tr-who{display:inline-flex;align-items:center;gap:6px;padding:3px 10px 3px 3px;border-radius:999px;background:var(--ds-surface-2);border:1px solid var(--ds-line);color:var(--ds-ink);font-weight:600;font-size:.82rem}
.tr-who.agent{padding-left:10px}
.tr-join{justify-content:center;font-size:1rem;min-height:3rem}
.tr-status{font-size:.84rem;color:var(--ds-muted);margin:0}
.tr-status.err{color:var(--ds-danger)}
.tr-stage-shell{border:1px solid var(--ds-line);border-radius:18px;background:var(--ds-surface);overflow:hidden;display:grid}
.tr-stage-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--ds-line)}
.tr-stage-tabs{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.tr-stage-host{min-height:180px}
`;

function injectStyles() {
  if (typeof document === 'undefined') return;
  adoptDesign(document);
  useStyle('tr-call-styles', STYLES);
}

/** Render a clean single-active-tab handoff prompt when `openBrowserOwner` throws `TAB_ACTIVE_ELSEWHERE`. */
export function renderTabTakeoverBanner(
  container: Element,
  { message = 'This page is already open in another tab.', onTakeover }: { message?: string; onTakeover?: () => unknown },
) {
  injectStyles();
  const button = el('button.ds-btn', { type: 'button' }, 'Use here');
  button.addEventListener('click', () => { button.disabled = true; void onTakeover?.(); });
  const box = el('section.tr-toast', { role: 'status', dataset: { tone: 'ask' } }, el('span', icon('devices'), el('span', message)), button);
  container.replaceChildren(box);
  return box;
}

const KINDS: readonly { id: NoteKind; label: string; mark: string }[] = [
  { id: 'note', label: 'Note', mark: '📝' },
  { id: 'decision', label: 'Decision', mark: '✅' },
  { id: 'action', label: 'Action', mark: '🎯' },
];
const clockTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// An agent's label: its page member name, else `@handle` (see `room.labelFor`).
const agentName = (a: { displayName?: string; handle?: string | null }) => a.displayName || (a.handle ? `@${a.handle}` : 'Agent');

const ctl = ({
  name, iconName, className = '', pressed, onClick,
}: {
  name: string; iconName: string; className?: string; pressed?: boolean; onClick: (event: MouseEvent) => unknown;
}) => {
  const label = el('span.lbl', name);
  const button = el(`button.tr-ctl${className ? `.${className}` : ''}`, { type: 'button', title: name }, el('span.ring', icon(iconName)), label);
  if (pressed !== undefined) button.setAttribute('aria-pressed', String(pressed));
  button.addEventListener('click', onClick);
  button.dataset.icon = iconName;
  return Object.assign(button, {
    setLabel(text: string, iconNext?: string) {
      if (label.textContent !== text) { label.textContent = text; button.title = text; }
      if (iconNext && button.dataset.icon !== iconNext) {
        button.dataset.icon = iconNext;
        (button.firstChild as Element).replaceChildren(icon(iconNext)); // the icon ring
      }
    },
  });
};

interface Tile {
  tile: HTMLElement;
  video: HTMLVideoElement;
  label: HTMLElement;
  face: HTMLElement;
  faceName: string | null;
}

/**
 * Mount a complete video/audio conferencing experience onto `container`:
 * lobby with preview, adaptive video grid, screen share, per-person on-device captions,
 * shared notes/decisions/actions (when the domain has them), opt-in transcript saving, and honest agent disclosure.
 */
export async function mountCallRoom({
  runtime = globalThis.window?.tendril,
  session,
  attachment,
  container,
  callId = 'main',
  title = 'Meeting Room',
  transcription = 'model',
  persistTranscript = false,
  agentAudio = 'ask',
  allowSyntheticGesture = false,
  stage = false,
  notes: notesOption = 'auto',
  loadVoice,
}: MountCallRoomOptions = {}) {
  if (!container) throw Error('mountCallRoom requires a container element');
  injectStyles();

  let dismissedConnectivityTip = false;
  const audioConsentPrompts = new Map<string, Parameters<NonNullable<MediaRoomOptions['onAgentAudioRequest']>>[0]>();
  let releaseReloadHold: (() => void) | null = null;
  let updateNotice: { kind: 'hot-swapped' | 'reload'; version: number } | null = null;
  let sharedNotes: CallNote[] = [];
  // Shared notes need the call domain (`callNoteAdd` + `callState.notes`); 'auto' turns them on once a read shows them.
  let notesEnabled = notesOption === true;

  const syncReloadHold = (joined: boolean) => {
    if (joined && !releaseReloadHold && typeof runtime?.publication?.hold === 'function') {
      releaseReloadHold = runtime.publication.hold();
    } else if (!joined && releaseReloadHold) {
      try { releaseReloadHold(); } catch {}
      releaseReloadHold = null;
    }
  };

  const offUpdate = typeof runtime?.publication?.onUpdate === 'function'
    ? runtime.publication.onUpdate(({ version, kind }) => {
        if (version === null) updateNotice = null;
        else if (kind === 'hot-swapped') updateNotice = { kind: 'hot-swapped', version };
        else updateNotice = { kind: 'reload', version };
        render(room.snapshot());
      })
    : () => {};

  const room = createMediaRoom({
    runtime, session, attachment, callId, transcription, persistTranscript, agentAudio, allowSyntheticGesture,
    ...(loadVoice ? { loadVoice } : {}),
    onAgentAudioRequest(req) {
      audioConsentPrompts.set(req.agentKey, req);
      render(room.snapshot());
    },
  });

  // Sync durable transcript and shared notes into the view.
  const refreshDurable = async () => {
    if (typeof session?.query !== 'function') return;
    try {
      const reply = (await session.query('callState', { callId })) as { value?: { utterances?: CallUtterance[]; notes?: CallNote[] } | null } | null | undefined;
      // A defined query answers `{ revision, value }`.
      const state = reply?.value;
      if (state?.utterances) room.setDurableUtterances(state.utterances);
      if (Array.isArray(state?.notes) && notesOption !== false) {
        sharedNotes = state.notes;
        notesEnabled = true;
        render(room.snapshot());
      }
    } catch {}
  };
  const offChange = typeof session?.onChange === 'function' ? session.onChange(() => { void refreshDurable(); }) : () => {};

  const root = el('div.tr-call');
  const callLayer = el('div.tr-call');
  root.append(callLayer);
  container.replaceChildren(root);

  // Persistent hot-swappable stage/facet area: lives beside the call layer so
  // call UI refreshes never unmount or blink the active facet's Shadow DOM.
  let facetsApi: MountedFacets | null = null;
  let stageShell: HTMLElement | null = null;
  if (stage && typeof runtime?.publication?.mountFacets === 'function') {
    const tabList = el('div.tr-stage-tabs', { role: 'tablist', 'aria-label': 'Shared views' });
    const copy = copyButton(() => (facetsApi ? facetsApi.url(facetsApi.current.id) : location.href), { label: 'Copy link to this view', copied: 'Link copied', className: 'ds-btn ghost sm' });
    const stageHost = el('div.tr-stage-host');
    stageShell = el('section.tr-stage-shell', { 'aria-label': 'Shared views' }, el('div.tr-stage-bar', tabList, copy), stageHost);
    root.append(stageShell);

    const renderTabs = ({ current, facets }: Parameters<NonNullable<MountFacetsOptions['onChange']>>[0]) => {
      tabList.replaceChildren(...facets.map(facet => el('button.tr-tab', {
        type: 'button', role: 'tab', 'aria-selected': String(facet.id === current.id), title: facet.description ?? '',
        onclick: () => { void facetsApi?.select(facet.id).catch(() => {}); },
      }, facet.title)));
    };

    const stageOptions: MountFacetsOptions = typeof stage === 'object' ? stage : {};
    try {
      facetsApi = await runtime.publication.mountFacets(stageHost, {
        ...stageOptions,
        context: {
          session,
          signals: session?.signals,
          rtc: attachment?.rtc,
          room,
          runtime,
          callId,
          ...(stageOptions.context && typeof stageOptions.context === 'object' ? stageOptions.context : {}),
        },
        onChange: renderTabs,
        onError(error: unknown) {
          stageHost.replaceChildren(el('div.tr-empty', el('span.tr-big', '🛠️'), el('b', 'This view couldn’t update'), el('span', error instanceof Error ? error.message : String(error))));
        },
      });
      renderTabs({ current: facetsApi.current, facets: facetsApi.list() });
    } catch {
      stageShell.remove();
      stageShell = null;
    }
  }

  let previewStream: MediaStream | null = null;
  const stopPreview = () => {
    for (const t of previewStream?.getTracks() ?? []) { try { t.stop(); } catch {} }
    previewStream = null;
  };

  // ───────────────────────────────────────── lobby
  // Built once per visit to the lobby, then updated in place. You appear under your name on this page
  // (the one you chose as a member), or as "Anonymous · <alias>" without one.
  const buildLobby = (): CallView => {
    const wants = { audio: true, video: true };
    const face = el('div.tr-face');
    const video = el('video', { autoplay: true, muted: true, playsInline: true });
    if (previewStream) video.srcObject = previewStream;
    const tile = el('div.tr-tile.mirror', video, face);
    const paintTile = () => {
      tile.classList.toggle('no-video', !previewStream || !wants.video);
      const { selfKey, displayName } = room.snapshot();
      if (face.dataset.name !== displayName) { face.dataset.name = displayName; face.replaceChildren(avatar(selfKey || displayName, { name: displayName })); }
    };
    const check = el('button.ds-btn.sm.secondary.tr-check', { type: 'button' }, icon('camera'), el('span', previewStream ? 'Stop preview' : 'Check camera'));
    check.addEventListener('click', async event => {
      if (!allowSyntheticGesture && !event.isTrusted) return;
      if (previewStream) { stopPreview(); video.srcObject = null; check.lastChild!.textContent = 'Check camera'; paintTile(); return; }
      try {
        previewStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        video.srcObject = previewStream; check.lastChild!.textContent = 'Stop preview'; wants.video = true; cam.setAttribute('aria-pressed', 'true'); paintTile();
      } catch (err) {
        setStatus(`Your camera isn’t available (${(err as Error).message}). You can still join with audio.`, true);
      }
    });
    const mic = ctl({
      name: 'Start with mic on', iconName: 'mic', className: 'toggle', pressed: true,
      onClick: () => {
        wants.audio = !wants.audio; mic.setAttribute('aria-pressed', String(wants.audio));
        mic.setLabel(wants.audio ? 'Start with mic on' : 'Start muted', wants.audio ? 'mic' : 'mic-off');
      },
    });
    const cam = ctl({
      name: 'Start with camera on', iconName: 'camera', className: 'toggle', pressed: true,
      onClick: () => {
        wants.video = !wants.video; cam.setAttribute('aria-pressed', String(wants.video));
        cam.setLabel(wants.video ? 'Start with camera on' : 'Start with camera off', wants.video ? 'camera' : 'camera-off');
        paintTile();
      },
    });
    tile.append(check, el('div.tr-preview-ctl', mic, cam));

    const you = el('p.tr-status');
    const here = el('div.tr-here', { 'aria-live': 'polite' });
    const status = el('p.tr-status', { role: 'status' });
    const setStatus = (text: string, error = false) => { status.textContent = text; status.classList.toggle('err', error); };
    const join = el('button.ds-btn.tr-join', { type: 'button' }, icon('camera'), 'Join call');
    const doJoin = async (event: MouseEvent) => {
      join.disabled = true;
      stopPreview();
      setStatus('Joining…');
      try {
        await room.join(event, { audio: true, video: true });
        if (!wants.audio) room.setAudioEnabled(false);
        if (!wants.video) room.setVideoEnabled(false);
      } catch (err) {
        join.disabled = false;
        setStatus(`Couldn’t join: ${(err as Error).message}. Check that this browser may use your camera and microphone, then try again.`, true);
      }
    };
    join.addEventListener('click', doJoin);

    const lobby = el(
      'section.tr-lobby',
      tile,
      el(
        'div.tr-side',
        el('h2', title),
        here,
        you,
        join, status,
        el('p.tr-status', 'Video goes straight between devices when it can. ', whatsThis('Calls connect people’s devices directly, through TURN when a network needs it. Larger calls move to the page’s SFU when it has one. Captions are made on each person’s own device and reach everyone even when video cannot.', { title: 'How calls connect' })),
      ),
    );
    paintTile();
    const update = (next: Snapshot) => {
      const youText = `You’ll appear as ${next.displayName}.`;
      if (you.textContent !== youText) you.textContent = youText;
      paintTile();
      const people = next.humans.filter(p => p.joined);
      here.replaceChildren(
        ...(people.length || next.agents.length ? [el('span', people.length ? 'Already here:' : 'Ready to help:')] : [el('span', 'Nobody else is here yet. Share this page to invite someone.')]),
        ...people.map(p => el('span.tr-who', avatar(p.peerId, { name: p.displayName }), p.displayName)),
        ...next.agents.map(a => el('span.tr-who.agent', { title: a.mode === 'audio' ? 'This agent asks to hear the call; you’ll be asked first.' : 'This agent only reads captions.' }, `${agentName(a)} (${a.mode === 'audio' ? 'audio' : 'transcript'})`)),
      );
    };
    return { element: lobby, update, destroy() {} };
  };

  // ───────────────────────────────────────── in the call
  const buildActive = (): CallView => {
    const heading = el('h2', title);
    const count = el('span.tr-count');
    const pills = el('div.tr-call-pills');
    const bar = el(
      'header.tr-call-bar',
      el('div', { style: 'display:flex;align-items:center;gap:.6rem;flex-wrap:wrap' }, heading, count),
      el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' }, pills,
        copyButton(() => location.href.split('#')[0], { label: 'Copy invite link', copied: 'Link copied', className: 'ds-btn ghost sm' })),
    );
    const notices = el('div.tr-notices');

    // Tiles are keyed by participant and kept: a re-render never recreates a <video>.
    const grid = el('div.tr-grid');
    const tiles = new Map<string, Tile>();
    const tileFor = (key: string): Tile => {
      let t = tiles.get(key);
      if (!t) {
        const video = el('video', { autoplay: true, playsInline: true });
        const label = el('span.tr-tile-label');
        const face = el('div.tr-face');
        const tile = el('div.tr-tile', video, face, el('div.tr-tag', el('span.tr-muted', { title: 'Muted' }, icon('mic-off')), label));
        t = { tile, video, label, face, faceName: null };
        tiles.set(key, t);
      }
      return t;
    };
    const paintTile = (
      t: Tile,
      { stream, label, name, key, speaking, muted, showVideo, mirror }:
      { stream: MediaStream | null; label: string; name: string; key: string; speaking: boolean; muted: boolean; showVideo: boolean; mirror?: boolean },
    ) => {
      if (t.video.srcObject !== stream) t.video.srcObject = stream;
      if (t.label.textContent !== label) t.label.textContent = label;
      // Which device the tile shows (its key): names repeat (one account's devices) or are absent
      if (key && t.tile.dataset.key !== key) t.tile.dataset.key = key;
      if (t.faceName !== name) { t.faceName = name; t.face.replaceChildren(avatar(key, { name })); }
      t.tile.classList.toggle('speaking', speaking);
      t.tile.classList.toggle('muted', muted);
      t.tile.classList.toggle('no-video', !showVideo);
      t.tile.classList.toggle('mirror', Boolean(mirror));
    };

    // Side panel: captions, and shared notes when the domain has them.
    let tab = 'captions';
    const tabs = el('div.tr-tabs', { role: 'tablist', 'aria-label': 'Call panel' });
    const saveToggle = el('button.ds-btn.ghost.sm', { type: 'button' });
    const head = el('div.tr-panel-head', tabs, saveToggle);
    const feed = el('div.tr-feed', { 'aria-live': 'polite', role: 'log', 'aria-label': 'Live captions' });
    const foot = el('div.tr-panel-foot');
    const panel = el('aside.tr-panel', head, feed, foot);

    // Shared notes composer: a kind, a line of text, and the conversation's last lines as one-click starting points.
    let kind: NoteKind = 'note';
    let ref: string | null = null;
    const placeholderFor = () => ({ note: 'Write a note for everyone', decision: 'What did you decide?', action: 'Who does what, by when?' })[kind];
    const kindButtons = KINDS.map(k => el('button.tr-kind', {
      type: 'button', 'aria-pressed': String(k.id === kind),
      onclick: () => {
        kind = k.id;
        for (const [i, b] of kindButtons.entries()) b.setAttribute('aria-pressed', String(KINDS[i]?.id === kind));
        noteInput.input.placeholder = placeholderFor();
      },
    }, `${k.mark} ${k.label}`));
    const composeBox = el('div');
    const noteInput = mountSmartInput(composeBox, {
      id: 'tr-note-text', placeholder: placeholderFor(), maxlength: 4000, field: 'call-note', chips: 'never',
      providers: [localSuggestions(() => room.snapshot().transcript.slice(-6).reverse().map(u => ({ value: u.text, detail: u.displayName })), { detail: u => u.detail })],
      // A suggestion carries its text only; the caption line it came from is found by it.
      onPick: s => { noteInput.setValue(s.value); ref = [...room.snapshot().transcript].reverse().find(u => u.text.trim() === s.value)?.utteranceId ?? null; },
      onInput: () => { ref = null; },
      onSubmit: () => void addNote(),
    });
    const add = el('button.ds-btn.sm', { type: 'button', onclick: () => void addNote() }, icon('plus'), 'Add');
    const compose = el('div.tr-compose', el('div.tr-kinds', ...kindButtons), el('div', { style: 'display:flex;gap:6px;align-items:start' }, el('div', { style: 'flex:1' }, composeBox), add));
    async function addNote(text = noteInput.input.value.trim(), noteKind: NoteKind = kind, refUtteranceId: string | null = ref) {
      if (!text) { noteInput.setError('Write something first, or pick a line from the conversation.'); return; }
      noteInput.setError(null);
      try {
        // Both are checked where the call is mounted: `room` needs the session, notes its `command`.
        await session!.command!('callNoteAdd', { callId, kind: noteKind, text: text.slice(0, 4000), ...(refUtteranceId ? { refUtteranceId } : {}) });
        if (text === noteInput.input.value.trim()) { noteInput.setValue(''); ref = null; }
        toast(`${KINDS.find(k => k.id === noteKind)!.label} added for everyone`);
        void refreshDurable();
      } catch (error) { toast(`Couldn’t add that: ${error instanceof Error ? error.message : String(error)}`, { tone: 'danger' }); }
    }

    let feedSignature = '';
    const paintPanel = (snap: Snapshot) => {
      const tabList = [{ id: 'captions', label: 'Captions', icon: 'captions', n: snap.transcript.length }, ...(notesEnabled ? [{ id: 'notes', label: 'Notes', icon: 'list', n: sharedNotes.length }] : [])];
      if (!tabList.some(t => t.id === tab)) tab = 'captions';
      const tabsSig = tabList.map(t => `${t.id}${t.n}${t.id === tab}`).join();
      if (tabs.dataset.sig !== tabsSig) {
        tabs.dataset.sig = tabsSig;
        tabs.replaceChildren(...tabList.map(t => el('button.tr-tab', {
          type: 'button', role: 'tab', 'aria-selected': String(t.id === tab),
          onclick: () => { tab = t.id; feedSignature = ''; paintPanel(room.snapshot()); },
        }, icon(t.icon), t.label, t.n ? el('span.n', String(t.n)) : null)));
      }
      saveToggle.hidden = tab !== 'captions';
      const saveText = snap.savingTranscript ? 'Stop saving' : 'Save transcript';
      if (saveToggle.textContent !== saveText) saveToggle.replaceChildren(icon(snap.savingTranscript ? 'close' : 'download'), saveText);
      saveToggle.onclick = () => room.setPersistTranscript(!snap.savingTranscript);
      compose.hidden = tab !== 'notes';
      if (compose.parentNode !== panel) panel.append(compose);
      foot.hidden = tab !== 'captions';
      foot.replaceChildren(
        el('span', snap.savingTranscript ? 'Saving for everyone on this page.' : 'Captions stay on screen and aren’t saved.'),
        whatsThis('Each person’s device turns their own speech into captions. Nothing is saved unless someone turns on “Save transcript”, and everyone sees a red “Saving transcript” pill while it’s on.', { title: 'Captions and privacy' }),
      );
      const sig = tab === 'captions'
        ? `c|${snap.namesKey}|${snap.transcript.length}|${snap.transcript.at(-1)?.utteranceId ?? ''}|${snap.transcript.at(-1)?.text?.length ?? 0}|${snap.transcript.filter(u => u.persisted).length}|${notesEnabled}`
        : `n|${snap.namesKey}|${sharedNotes.length}|${sharedNotes.at(-1)?.id ?? ''}`;
      if (sig === feedSignature) return;
      feedSignature = sig;
      const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
      feed.setAttribute('aria-label', tab === 'captions' ? 'Live captions' : 'Shared notes');
      if (tab === 'captions') {
        feed.replaceChildren(...(snap.transcript.length === 0
          ? [el('div.tr-empty', el('span.tr-big', '💬'), el('b', 'Captions appear here'), el('span', 'As people talk, each line shows up with their name.'))]
          : snap.transcript.slice(-100).map(u => el(
              'div.tr-utt',
              avatar(u.author ?? u.displayName, { name: u.displayName }),
              el('div.tr-utt-meta', el('b', u.displayName), el('span', clockTime(u.startedAtMs)), u.persisted ? el('span', { title: 'Saved for everyone on this page' }, '· saved') : null),
              el('div.tr-utt-text', u.text),
              notesEnabled ? el('button.ds-btn.ghost.sm.tr-pin', { type: 'button', title: 'Turn this into an action item', onclick: () => void addNote(u.text, 'action', u.utteranceId) }, '🎯') : null,
            ))));
      } else {
        const groups = KINDS.map((k): [typeof k, CallNote[]] => [k, sharedNotes.filter(n => n.kind === k.id)]).filter(([, items]) => items.length);
        feed.replaceChildren(...(sharedNotes.length === 0
          ? [el('div.tr-empty', el('span.tr-big', '📝'), el('b', 'Nothing noted yet'), el('span', 'Add a note, a decision or an action below. Everyone on this page sees it, during and after the call.'))]
          : groups.map(([k, items]) => el(
              'div.tr-notes',
              el('div.tr-utt-meta', el('b', `${k.label}s`), el('span', String(items.length))),
              ...items.slice(-40).map(n => el('div.tr-note', { dataset: { kind: n.kind } }, el('span.k', k.mark), el('span.t', n.text), el('span.m', `${room.labelFor(n.author)} · `, timeAgo(n.atMs)))),
            ))));
      }
      if (atBottom || tab === 'captions') feed.scrollTop = feed.scrollHeight;
    };

    // Controls: one row of round buttons. Text labels stay accessible names on phones.
    const micBtn = ctl({ name: 'Mute mic', iconName: 'mic', className: 'toggle', pressed: true, onClick: () => room.setAudioEnabled(!room.snapshot().audioEnabled) });
    const camBtn = ctl({ name: 'Turn off camera', iconName: 'camera', className: 'toggle', pressed: true, onClick: () => room.setVideoEnabled(!room.snapshot().videoEnabled) });
    const screenBtn = ctl({
      name: 'Share screen', iconName: 'screen',
      onClick: event => {
        if (room.snapshot().screenSharing) room.stopScreenShare();
        else void room.startScreenShare(event).catch((error: unknown) => {
          const name = error instanceof Error ? error.name : undefined;
          if (name !== 'NotAllowedError') toast(`Couldn’t share your screen: ${error instanceof Error ? error.message : String(error)}`, { tone: 'danger' });
        });
      },
    });
    const leaveBtn = ctl({ name: 'Leave call', iconName: 'hangup', className: 'danger', onClick: () => { void room.leave(); } });
    const controls = el('div.tr-controls', { role: 'toolbar', 'aria-label': 'Call controls' }, micBtn, camBtn, screenBtn, leaveBtn);

    const main = el('div.tr-call-main', grid, panel);
    const element = el('div.tr-call', bar, notices, main, controls);

    let pillSig = '', noticeSig = '';
    const update = (snap: Snapshot) => {
      const people = snap.humans.length + 1;
      count.textContent = `${people} ${people === 1 ? 'person' : 'people'}${snap.agents.length ? ` · ${snap.agents.length} ${snap.agents.length === 1 ? 'agent' : 'agents'}` : ''}`;

      // Pills: honest disclosure of every agent, transcript saving, the SFU, failed links and live stage updates.
      const failedCount = snap.humans.filter(p => p.transportKind === 'failed').length;
      const pillSpecs = [
        ...snap.agents.map(agent => (agent.mode === 'audio' || agent.mode === 'av'
          ? ['audio', `${agentName(agent)} · ${agent.audioApproved ? 'Listening to audio' : 'Audio requested'}`, 'This agent can hear the call only after someone allows it.']
          : ['', `${agentName(agent)} · Transcript only`, 'This agent reads captions; it can’t hear audio or see video.'])),
        ...(snap.savingTranscript ? [['saving', 'Saving transcript', 'Captions are being saved to this page for everyone on it.']] : []),
        ...(snap.transportKind === 'sfu' ? [['live', snap.e2ee?.enabled ? 'SFU · E2E encrypted' : 'Through the SFU', snap.e2ee?.enabled
          ? `Video and audio are end-to-end encrypted (${snap.e2ee.algorithm}) before leaving this device; the SFU only forwards ciphertext.`
          : 'This call is larger than direct connections carry, or a network needed it: video goes through the page’s SFU.']] : []),
        ...(failedCount > 0 ? [['warn', `${failedCount} without video · captions still work`, 'A direct connection to them could not be made, even through TURN. Captions, notes and chat still reach them.']] : []),
        ...(updateNotice?.kind === 'hot-swapped' ? [['live', `Shared view updated (v${updateNotice.version})`, 'A new version of this page’s views arrived without interrupting the call.']] : []),
      ];
      const nextPillSig = JSON.stringify([pillSpecs, updateNotice?.kind === 'reload' ? updateNotice.version : null]);
      if (nextPillSig !== pillSig) {
        pillSig = nextPillSig;
        pills.replaceChildren(
          ...pillSpecs.map(([cls, text, hint]) => el(`span.tr-pill${cls ? `.${cls}` : ''}`, { title: hint }, text)),
          ...(updateNotice?.kind === 'reload' ? [el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => runtime?.publication?.update?.() }, icon('refresh'), `Update ready · Reload`)] : []),
        );
      }

      // Notices: links that could not be made, the SFU stopping, joining with audio only, and agents asking to hear the call.
      const showLinkTip = failedCount > 0 && snap.transportKind !== 'sfu' && !dismissedConnectivityTip;
      const nextNoticeSig = JSON.stringify([showLinkTip, snap.sfuAvailable, snap.sfuStopped, snap.notice?.code, [...audioConsentPrompts.keys()], snap.namesKey]);
      if (nextNoticeSig !== noticeSig) {
        noticeSig = nextNoticeSig;
        const dismiss = (onClick: () => unknown) => el('button.ds-btn.ghost.sm', { type: 'button', 'aria-label': 'Dismiss', onclick: onClick }, icon('close'));
        notices.replaceChildren(
          ...(snap.notice ? [el('div.tr-toast', { role: 'status', dataset: { tone: 'warn' } },
            el('span', icon('camera-off'), el('span', snap.notice.message)))] : []),
          ...(snap.sfuStopped ? [el('div.tr-toast', { role: 'status', dataset: { tone: 'warn' } },
            el('span', icon('cloud'), el('span', snap.sfuStopped === 'usage'
              ? 'This page’s SFU allowance is used up for this month, so the call went back to direct connections.'
              : snap.sfuStopped === 'e2ee_unsupported'
                ? 'This browser does not support end-to-end encrypted SFU media, so this private call stayed on direct connections.'
                : 'The page’s SFU stopped answering, so the call went back to direct connections.')))] : []),
          ...(showLinkTip ? [el('div.tr-toast', { role: 'status', dataset: { tone: 'warn' } },
            el('span', icon('cloud'), el('span', `${failedCount === 1 ? 'A direct connection to someone' : 'Direct connections to some people'} could not be made, even through TURN. Captions, notes and chat still reach everyone.`)),
            el('div.tr-acts', dismiss(() => { dismissedConnectivityTip = true; noticeSig = ''; update(room.snapshot()); })))] : []),
          ...[...audioConsentPrompts.values()].map(req => el(
            'div.tr-toast',
            { role: 'alert', dataset: { tone: 'ask' } },
            el('span', icon('mic'), el('span', el('b', `${room.labelFor(req.agentKey, { handle: req.handle })} wants to hear the call. `), 'It reads captions now; allowing audio lets it listen live.')),
            el(
              'div.tr-acts',
              el('button.ds-btn.sm', { type: 'button', onclick: () => { audioConsentPrompts.delete(req.agentKey); room.approveAgentAudio(req.agentKey, true); } }, 'Allow audio'),
              el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => { audioConsentPrompts.delete(req.agentKey); room.approveAgentAudio(req.agentKey, false); } }, 'Transcript only'),
            ),
          )),
        );
      }

      // Tiles: you first, then everyone else, in roster order.
      const keep = new Set(['self']);
      const self = tileFor('self');
      paintTile(self, {
        stream: snap.screenSharing && snap.screenStream ? snap.screenStream : snap.localStream,
        key: snap.selfKey || snap.displayName,
        name: snap.displayName,
        label: `${snap.displayName} (You)${snap.audioEnabled ? '' : ' · Muted'}`,
        speaking: snap.speakingLevel > 0.08,
        muted: !snap.audioEnabled,
        showVideo: Boolean(snap.localStream) && (snap.videoEnabled || snap.screenSharing),
        mirror: !snap.screenSharing,
      });
      const order = [self.tile];
      for (const peer of snap.humans) {
        keep.add(peer.peerId);
        const t = tileFor(peer.peerId);
        paintTile(t, {
          stream: peer.stream,
          key: peer.peerId,
          name: peer.displayName,
          label: `${peer.displayName}${peer.muted ? ' · Muted' : ''}${peer.transportKind === 'failed' ? ' · No direct connection' : peer.mediaAvailable ? '' : ' · Connecting'}`,
          speaking: peer.speaking,
          muted: peer.muted,
          showVideo: Boolean(peer.stream) && (peer.cameraOn || peer.screenSharing) && peer.mediaAvailable,
        });
        order.push(t.tile);
      }
      for (const [key, t] of tiles) if (!keep.has(key)) { t.video.srcObject = null; t.tile.remove(); tiles.delete(key); }
      if (order.some((node, i) => grid.children[i] !== node) || grid.children.length !== order.length) grid.replaceChildren(...order);
      grid.dataset.count = String(order.length);

      micBtn.setAttribute('aria-pressed', String(snap.audioEnabled));
      micBtn.setLabel(snap.audioEnabled ? 'Mute mic' : 'Unmute mic', snap.audioEnabled ? 'mic' : 'mic-off');
      camBtn.setAttribute('aria-pressed', String(snap.videoEnabled));
      camBtn.setLabel(snap.videoEnabled ? 'Turn off camera' : 'Turn on camera', snap.videoEnabled ? 'camera' : 'camera-off');
      screenBtn.classList.toggle('on', snap.screenSharing);
      screenBtn.setLabel(snap.screenSharing ? 'Stop sharing' : 'Share screen');
      paintPanel(snap);
    };
    return { element, update, destroy() { for (const t of tiles.values()) t.video.srcObject = null; } };
  };

  // The lobby and the call are each built once and then updated in place.
  let active: CallView | null = null;
  let activeJoined: boolean | null = null;
  const render = (snap: Snapshot) => {
    syncReloadHold(snap.joined);
    if (!active || activeJoined !== snap.joined) {
      active?.destroy();
      active = snap.joined ? buildActive() : buildLobby();
      activeJoined = snap.joined;
      callLayer.replaceChildren(active.element);
    }
    active.update(snap);
  };

  const offRoom = room.subscribe(render);
  void refreshDurable();

  return Object.freeze({
    room,
    facets: facetsApi,
    async dispose() {
      stopPreview();
      offUpdate();
      offRoom();
      offChange();
      syncReloadHold(false);
      active?.destroy();
      await facetsApi?.dispose();
      await room.dispose();
    },
  });
}
