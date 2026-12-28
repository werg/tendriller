// The Puzzles window lists the bundled games. Choosing one opens that game in
// the picker's place. Each game keeps its own asset, checkpoints and history.
import { puzzleGames } from './gui-catalog.ts';

/** The games whose name or description contains every word of `query`. */
export function matchPuzzles(
  query: unknown,
  games: readonly { id: string; title: string; description?: string }[] = puzzleGames,
) {
  const words = String(query).toLowerCase().split(/\s+/u).filter(Boolean);
  return games.filter(game => {
    const text = `${game.title} ${game.description ?? ''}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function mountPuzzlePicker(
  body: HTMLElement,
  { choose, warm = () => {} }: { choose: (id: string) => unknown; warm?: (id: string) => unknown },
) {
  const root = document.createElement('div');
  root.className = 'puzzle-picker';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Find a puzzle';
  search.setAttribute('aria-label', 'Find a puzzle');
  search.autocomplete = 'off';
  search.spellcheck = false;
  const grid = document.createElement('div');
  grid.className = 'puzzle-grid';
  const note = document.createElement('p');
  note.className = 'puzzle-note';
  note.setAttribute('role', 'status');
  let busy = false;
  const cards = puzzleGames.map(game => {
    const card = document.createElement('button');
    card.type = 'button';
    card.dataset.puzzle = game.id;
    const name = document.createElement('strong');
    name.textContent = game.title;
    const about = document.createElement('small');
    about.textContent = game.description;
    card.append(name, about);
    let hover: ReturnType<typeof setTimeout> | undefined;
    card.onpointerenter = () => { hover = setTimeout(() => warm(game.id), 180); };
    card.onpointerleave = () => clearTimeout(hover);
    card.onfocus = () => warm(game.id);
    card.onclick = () => void pick(game);
    return card;
  });
  grid.append(...cards);
  root.append(search, grid, note);
  body.replaceChildren(root);

  function filter() {
    const shown = new Set(matchPuzzles(search.value).map(game => game.id));
    for (const card of cards) card.hidden = !shown.has(card.dataset.puzzle ?? '');
    note.textContent = shown.size ? '' : 'No puzzle matches your search.';
  }
  async function pick(game: (typeof puzzleGames)[number]) {
    if (busy) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    // The dimmed cards take no choice until this game is open; they keep the focus
    for (const card of cards) card.setAttribute('aria-disabled', 'true');
    note.textContent = `Opening ${game.title}…`;
    try {
      await choose(game.id);
      note.textContent = '';
    } catch (error) {
      note.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      for (const card of cards) card.removeAttribute('aria-disabled');
    }
  }
  search.addEventListener('input', filter);
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    const first = cards.find(card => !card.hidden);
    if (first) { event.preventDefault(); first.click(); }
  });
  return {
    update() {},
    fit() {},
    focus: () => search.focus({ preventScroll: true }),
    destroy() { busy = true; },
  };
}
