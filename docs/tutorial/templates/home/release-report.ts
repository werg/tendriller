export interface Release {
  version: string;
  source: string;
  digest: string;
  revoked?: boolean;
}

/** What the team release endpoint answers. */
export interface ReleaseState {
  recoverable?: boolean;
  enabled?: boolean;
  policyChanged?: boolean;
  pins?: unknown;
  base?: unknown;
  revision?: number;
  plan?: { id: string; status: string };
  live?: string;
  production?: Record<string, Release | undefined>;
  staged?: Record<string, Release | undefined>;
  error?: { message?: string } | string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  cls = '',
): HTMLElementTagNameMap[K] {
  return Object.assign(document.createElement(tag), { textContent: text, className: cls });
}

const projects: readonly (readonly [string, string])[] = [
  ['tendriller', 'Tendriller'],
  ['chronolog', 'Chronolog'],
  ['chronolog-os', 'Chronolog OS'],
];

const phases: Readonly<Record<string, string>> = {
  staged: 'Testing on staging',
  authorized: 'Approved for distribution',
  deploying: 'Verifying deployment',
  live: 'Live',
  abandoned: 'Stopped',
};

export function mountTeamReleases(root: HTMLElement, team: string, endpoint: string): Promise<void> {
  const panel = el('section', '', 'ds-card');
  const content = el('div', '');
  const feedback = el('p', 'Checking release settings…', 'ds-muted');
  feedback.role = 'status';
  panel.append(el('h2', '@' + team + ' releases'), content, feedback);
  root.replaceChildren(panel);
  const button = (text: string, fn: () => unknown): HTMLButtonElement => {
    const b = el('button', text, 'ds-btn secondary sm');
    b.type = 'button';
    b.onclick = fn;
    return b;
  };
  let busy = false;
  async function load(action?: string, revision?: number, digest?: string): Promise<void> {
    if (busy) return;
    busy = true;
    feedback.textContent = action ? 'Saving release settings…' : 'Checking release settings…';
    try {
      const response = await fetch(endpoint, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...(action && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, revision, digest }),
        }),
      });
      const state = (await response.json()) as ReleaseState;
      if (!response.ok) {
        const message =
          (state.error && typeof state.error === 'object' && state.error.message) ||
          (typeof state.error === 'string' && state.error) ||
          'Only the team owner linked to the GitHub repositories can manage releases.';
        throw Error(message);
      }
      render(state);
      feedback.textContent = action ? 'Release settings saved.' : '';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      feedback.replaceChildren(
        document.createTextNode(message + ' '),
        button('Refresh', () => load()),
      );
    } finally {
      busy = false;
    }
  }
  function render(s: ReleaseState): void {
    content.replaceChildren();
    if (s.recoverable) {
      content.append(
        el('h3', 'Recover release history'),
        el(
          'p',
          'Restore the last server backup. Releases will remain paused until you review the restored versions and resume.',
        ),
        button('Restore and pause', () => load('restore')),
      );
      return;
    }
    const active = Boolean(s.enabled && !s.policyChanged);
    content.append(
      el(
        'h3',
        !s.pins
          ? 'Set up releases'
          : s.policyChanged
            ? 'Review updated policy'
            : active
              ? 'Automatic releases enabled'
              : 'Releases paused',
      ),
    );
    content.append(
      el(
        'p',
        'When protected main passes its required checks, GitHub builds the release and Tendriller signs the exact tested files. The server manages recovery. Existing pages keep their OS images.',
      ),
    );
    if (s.plan) {
      content.append(
        el('p', 'Latest rollout · ' + (phases[s.plan.status] || s.plan.status) + ' · ' + s.plan.id.slice(0, 12)),
      );
    }
    if (s.live && s.live !== s.plan?.id) content.append(el('p', 'Last verified live plan · ' + s.live.slice(0, 12)));
    for (const [product, title] of projects) {
      const row = el('article', '');
      row.style.cssText = 'border-top:1px solid var(--ds-line);padding:14px 0;overflow-wrap:anywhere';
      row.append(el('strong', title), el('div', 'werg/' + product, 'ds-muted'));
      const current = s.production?.[product];
      const pending = s.staged?.[product];
      if (current) {
        row.append(
          el(
            'p',
            (current.revoked ? 'Revoked' : 'Approved') + ' · ' + current.version + ' · ' + current.source.slice(0, 10),
          ),
        );
        if (!current.revoked) {
          row.append(
            button('Revoke ' + title, () => {
              if (confirm('Block future use of this release? This does not roll back a running deployment.')) {
                void load('revoke', s.revision, current.digest);
              }
            }),
          );
        }
      } else if (s.pins) row.append(el('p', 'No approved release yet'));
      if (pending && pending.digest !== current?.digest) row.append(el('p', 'Staged · ' + pending.source.slice(0, 10)));
      content.append(row);
    }
    const change = button(
      active ? 'Pause releases' : s.pins ? 'Approve policy and resume' : 'Enable automated releases',
      () => {
        if (
          confirm(
            active
              ? 'Stop new release approvals for all three repositories?'
              : 'Authorize these three repositories to release automatically after their protected main checks pass?',
          )
        ) {
          void load(active ? 'pause' : 'enable', s.revision);
        }
      },
    );
    change.className = 'ds-btn';
    content.append(
      change,
      button('Refresh', () => load()),
    );
    if (s.pins) {
      const details = el('details', '');
      const code = el('code', JSON.stringify({ base: s.base, pins: s.pins }));
      code.style.overflowWrap = 'anywhere';
      details.append(
        el('summary', 'GitHub configuration and key management'),
        el('p', 'Verify the public release identities and save this value as RELEASE_CHANNELS in GitHub.'),
        code,
        button('Copy public configuration', async () => {
          try {
            await navigator.clipboard.writeText(code.textContent ?? '');
            feedback.textContent = 'Copied public configuration.';
          } catch {
            feedback.textContent = 'Select and copy the configuration above.';
          }
        }),
        button('Rotate signing keys', () => {
          if (confirm('Replace the three signing keys? Pending releases will need to be staged again.')) {
            void load('rotate', s.revision);
          }
        }),
      );
      content.append(details);
    }
  }
  return load();
}
