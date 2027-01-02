// What the toolbar says. One rule stands above the others: "Verified" only if everything that had to be
// checked was checked, in the bytes the browser ran, against a release that its log just confirmed.

/** `bytes`: the responses the browser ran (Firefox). `copy`: second copies, fetched beside them (Chrome). */
export type Via = 'bytes' | 'copy';

export interface DocumentCheck {
  /** `unseen`: it reached the tab without a response that could be read, as from a service worker. */
  readonly kind: 'waiting' | 'unseen' | 'ordinary' | 'verified-page' | 'approval-window' | 'platform-page';
  /** It runs something that the release doesn't have, or could. */
  readonly problems: readonly string[];
  /** It runs nothing else, but isn't all as this extension knows it. */
  readonly doubts: readonly string[];
  /** The platform files it can't work without. Each has to have been seen. */
  readonly needs: readonly string[];
}

/** `unlisted`: code that the release doesn't have. `unread`: it couldn't be compared. */
export type FileState = 'matches' | 'differs' | 'unlisted' | 'unread';

export interface PageCheck {
  readonly url: string;
  readonly document: DocumentCheck;
  readonly files: Readonly<Record<string, FileState>>;
  /** The digests of all the releases that something of this page was compared with. */
  readonly platformIds: readonly string[];
}

export interface ReleaseStatus {
  readonly state: 'unpinned' | 'reading' | 'unreachable' | 'current';
  readonly reason?: string;
  readonly platformId?: string;
  readonly version?: string;
  readonly sourceCommit?: string;
  readonly cutTimeMs?: number;
}

export interface View {
  readonly state: 'verified' | 'copy' | 'checking' | 'unchecked' | 'refused';
  readonly badge: string;
  readonly color: string;
  readonly title: string;
  readonly details: readonly string[];
  readonly url: string;
  readonly matching: number;
  readonly release: ReleaseStatus;
}

const LOOK = {
  verified: { badge: '✓', color: '#1f7a4d' },
  copy: { badge: '≈', color: '#2f5ec4' },
  checking: { badge: '…', color: '#5d6278' },
  unchecked: { badge: '?', color: '#8a5a00' },
  refused: { badge: '!', color: '#b42318' },
} as const;

const NAMES: Record<DocumentCheck['kind'], string> = {
  waiting: 'This page', unseen: 'This page', ordinary: 'This page',
  'verified-page': 'This verified page', 'approval-window': 'This approval window', 'platform-page': 'This page of the platform',
};

export function judge(page: PageCheck, release: ReleaseStatus, via: Via): View {
  const { document, files } = page;
  const paths = (...states: FileState[]) => Object.keys(files).filter(path => states.includes(files[path]!)).sort();
  const view = (state: View['state'], title: string, details: readonly string[] = []): View =>
    ({ state, ...LOOK[state], title, details, url: page.url, matching: paths('matches').length, release });

  const wrong = [
    ...document.problems,
    ...paths('differs').map(path => `${path} is not the file that was signed.`),
    ...paths('unlisted').map(path => `${path} is not in the signed release.`),
  ];
  if (wrong.length) {
    return view('refused', via === 'bytes' ? 'Blocked: code that is not the signed release' : 'Warning: this host serves code that is not the signed release. It was not blocked', wrong);
  }
  if (release.state === 'unpinned') return view('unchecked', 'Not checked: no release log is pinned', ['Pin the ID and address of the release log in the settings.']);
  if (release.state === 'unreachable') return view('unchecked', 'Not verified: the release log gave no answer that holds', [release.reason ?? 'It could not be read.']);
  if (document.kind === 'unseen') {
    return view('unchecked', 'Not checked: this page did not come from the network', ['It was open before, or the browser or the page’s service worker had a saved copy. Load it again from the network to check it.']);
  }
  if (document.kind === 'ordinary') {
    return view('unchecked', 'Not a verified page', ['Its code is its author’s or its host’s, and nothing signed says what it should be. Files of the platform that it loads are still compared.']);
  }
  const unread = paths('unread').map(path => `${path} could not be compared.`);
  if (document.doubts.length || unread.length) return view('unchecked', 'Not verified: not everything could be checked', [...document.doubts, ...unread]);
  if (release.state === 'current' && page.platformIds.some(id => id !== release.platformId)) {
    return view('unchecked', 'Not verified: it was checked against an earlier release', ['Load it again to check it against the current one.']);
  }
  const missing = document.needs.filter(path => files[path] !== 'matches');
  if (release.state !== 'current' || document.kind === 'waiting' || missing.length || !page.platformIds.length) {
    return view('checking', 'Checking. Not verified yet', missing.map(path => `${path} has not been seen yet.`));
  }
  const name = NAMES[document.kind];
  return via === 'bytes'
    ? view('verified', `Verified: ${name.toLowerCase()} runs the signed release ${release.version ?? ''}`.trim())
    : view('copy', `Weaker check: a second copy of the code matches the signed release ${release.version ?? ''}`.trim(),
      [`${name} was compared by copies that this extension fetched itself. This browser doesn’t show extensions the code that it ran, and a host could serve the two differently.`]);
}
