// Whether the log's OS runs an older image than this page ships. The owner's device upgrades it
// when it opens the page (agent.mjs); an administrator elsewhere is told an update is available,
// and nobody else is. os-image.json holds the shipped digest (`npm run desktop:os-image` writes
// it); a page built without it never reports an update.
import { releaseUrl } from './release-url.mjs';

const OS_TOPIC = 'os/desktop';
let shipped;

export async function osUpdateAvailable(session) {
  shipped ??= fetch(releaseUrl('./os-image.json', import.meta.url))
    .then(response => response.ok ? response.json() : null).catch(() => null);
  const image = (await shipped)?.image;
  if (typeof image !== 'string') return false;
  const view = await session.readView();
  const bound = await view.query(OS_TOPIC, { query: 'image' }).catch(() => undefined);
  // An OS bound before images had a digest answers null: it is older too.
  return bound !== undefined && bound !== image;
}

export function osUpdateNote() {
  const note = document.createElement('span');
  note.textContent = 'Update available';
  note.title = "A newer OS image is available. The owner's device installs it when it next opens this page; running programs keep going.";
  return note;
}
