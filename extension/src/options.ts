import { DEFAULT_HOSTS, parseSettings, readSettings } from './settings.ts';
import type { Settings } from './settings.ts';
import { api } from './webext.ts';

const field = (id: string): HTMLInputElement | HTMLTextAreaElement => document.getElementById(id) as HTMLInputElement;
const said = document.getElementById('said')!;
const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function fill({ release, hosts }: Settings): void {
  field('log-id').value = release?.logId ?? '';
  field('log-url').value = release?.logUrl ?? '';
  field('channel').value = release?.viewName ?? 'channel/production';
  field('hosts').value = hosts.join('\n');
}

document.getElementById('form')!.addEventListener('submit', event => {
  event.preventDefault();
  let settings: Settings;
  try {
    const logId = field('log-id').value.trim(), logUrl = field('log-url').value.trim();
    settings = parseSettings({
      release: logId || logUrl ? { logId, logUrl, viewName: field('channel').value.trim() } : null,
      hosts: field('hosts').value.split(/\s+/u).filter(Boolean),
    });
  } catch (error) { said.textContent = why(error); return; }
  // Asked for before anything is awaited: the browser only allows it in the click itself
  const origins = [...settings.hosts, ...(settings.release ? [`${new URL(settings.release.logUrl).protocol}//${new URL(settings.release.logUrl).hostname}/*`] : [])];
  api.permissions.request({ origins: [...new Set(origins)] }).then(async granted => {
    if (!granted) { said.textContent = 'Not saved: without access to these hosts nothing on them can be checked.'; return; }
    await api.storage.local.set({ settings });
    fill(settings);
    said.textContent = settings.release ? 'Saved. Load open pages again to check them.' : 'Saved. No release log is pinned, so nothing will be verified.';
  }).catch((error: unknown) => { said.textContent = why(error); });
});

await readSettings(api.storage.local).then(fill, (error: unknown) => {
  fill({ release: null, hosts: DEFAULT_HOSTS });
  said.textContent = why(error);
});
