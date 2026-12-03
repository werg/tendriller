// Reactive Live Schema & Reducers Explorer for Chronolog apps.
// Automatically re-renders whenever an admin, agent, or writer evolves `chronolog-db`
// tables, RLS predicates, user-owned dynamic tables, or `$reducers` ES Module bindings.

const STYLE = `.tse-root{font-size:.9rem;line-height:1.45;display:grid;gap:12px}
.tse-grid{display:grid;gap:10px;margin-top:8px;grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr))}
.tse-card{border:1px solid var(--ds-line,#cbd6cd);border-radius:16px;padding:14px 16px;background:var(--ds-surface,rgba(127,127,127,.04))}
.tse-grid>div{border-radius:12px;padding:10px 12px;background:var(--ds-surface-2,rgba(127,127,127,.06))}
.tse-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.tse-head small{color:var(--ds-muted,inherit);font-weight:400}
.tse-badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:.75rem;font-weight:650;background:color-mix(in srgb,var(--ds-accent,#14684d) 13%,transparent);color:var(--ds-accent-ink,inherit)}
.tse-cols{display:flex;flex-wrap:wrap;gap:5px;margin:6px 0}
.tse-col{padding:2px 8px;border-radius:999px;border:1px solid var(--ds-line,#cbd6cd);background:var(--ds-surface,transparent);font-family:var(--ds-mono,ui-monospace,monospace);font-size:.76rem}
.tse-rls{font-family:var(--ds-mono,ui-monospace,monospace);font-size:.74rem;color:var(--ds-muted,inherit);margin:4px 0 0;overflow-wrap:anywhere}
.tse-rls b{font-family:var(--ds-font,inherit);font-weight:650}
.tse-list{margin:6px 0 0;padding:0;list-style:none;display:grid;gap:4px}
.tse-list li{display:flex;gap:6px;flex-wrap:wrap;align-items:baseline;padding:6px 10px;border-radius:10px;background:var(--ds-surface-2,rgba(127,127,127,.06))}
.tse-list code{font-size:.76rem;color:var(--ds-muted,inherit);overflow-wrap:anywhere}
.tse-empty{margin:0;color:var(--ds-muted,inherit)}`;

export function mountSchemaExplorer({ root, session, sqlTopics } = {}) {
  if (!root || !session) return { refresh: async () => {}, destroy() {} };
  if (typeof document !== 'undefined' && !document.getElementById('tse-style')) {
    document.head?.append(Object.assign(document.createElement('style'), { id: 'tse-style', textContent: STYLE }));
  }
  const container = document.createElement('div');
  container.className = 'tse-root';
  root.append(container);
  let destroyed = false;

  async function refresh() {
    if (destroyed) return;
    const reducers = (await session.topic?.('$reducers')) ?? { imports: {}, topics: {} };
    const topicMap = reducers.topics ?? {};
    const targetSqlTopics = Array.isArray(sqlTopics) && sqlTopics.length
      ? sqlTopics
      : Object.entries(topicMap)
          .filter(([name, binding]) => !name.startsWith('$') && binding?.module === 'chronolog/sql')
          .map(([name]) => name);

    const frag = document.createDocumentFragment();

    // 1. Live SQL topics
    for (const topicName of targetSqlTopics) {
      let schema = null;
      try {
        schema = (await session.query(topicName, { kind: 'schema' }))?.value ?? null;
      } catch { schema = null; }
      const section = document.createElement('div');
      section.className = 'tse-card';
      const head = document.createElement('div');
      head.className = 'tse-head';
      const title = document.createElement('strong');
      title.textContent = `Database “${topicName}”`;
      const meta = document.createElement('span');
      meta.className = 'tse-badge';
      meta.textContent = schema
        ? `version ${schema.schemaVersion ?? 0} · ${schema.allowUserDdl ? 'anyone may add tables' : 'only admins change tables'}`
        : 'not set up yet';
      head.append(title, meta);
      section.append(head);

      const tables = Array.isArray(schema?.tables) ? schema.tables : [];
      if (!tables.length) {
        const empty = document.createElement('p');
        empty.className = 'tse-empty';
        empty.textContent = 'No tables yet. They appear here as soon as someone (or your agent) creates one.';
        section.append(empty);
      } else {
        const grid = document.createElement('div');
        grid.className = 'tse-grid';
        for (const tbl of tables) {
          const item = document.createElement('div');
          const tHead = document.createElement('div');
          tHead.className = 'tse-head';
          const tName = document.createElement('strong');
          tName.append(tbl.name, Object.assign(document.createElement('small'), { textContent: tbl.type === 'table' ? '' : ` · ${tbl.type}` }));
          tHead.append(tName);
          if (tbl.owner) {
            const own = document.createElement('span');
            own.className = 'tse-badge';
            own.textContent = `personal · ${tbl.owner.slice(0, 8)}…`;
            own.title = `Only ${tbl.owner} can write here`;
            tHead.append(own);
          }
          item.append(tHead);
          if (Array.isArray(tbl.columns) && tbl.columns.length) {
            const cols = document.createElement('div');
            cols.className = 'tse-cols';
            for (const col of tbl.columns) {
              const chip = document.createElement('span');
              chip.className = 'tse-col';
              chip.textContent = col;
              cols.append(chip);
            }
            item.append(cols);
          }
          if (tbl.rls && typeof tbl.rls === 'object') {
            const rlsLine = document.createElement('div');
            rlsLine.className = 'tse-rls';
            rlsLine.append(Object.assign(document.createElement('b'), { textContent: 'Who may write: ' }), Object.entries(tbl.rls).map(([k, v]) => `${k} when ${v}`).join(' · '));
            rlsLine.title = 'Row-level write rules (RLS)';
            item.append(rlsLine);
          }
          grid.append(item);
        }
        section.append(grid);
      }
      frag.append(section);
    }

    // 2. Hash-pinned $reducers bindings
    const redCard = document.createElement('div');
    redCard.className = 'tse-card';
    const rHead = document.createElement('div');
    rHead.className = 'tse-head';
    const rTitle = document.createElement('strong');
    rTitle.textContent = 'Page logic';
    rTitle.title = 'Hash-pinned $reducers bindings: every device runs exactly this code';
    const rCount = document.createElement('span');
    rCount.className = 'tse-badge';
    const appTopics = Object.entries(topicMap).filter(([name]) => !name.startsWith('$'));
    rCount.textContent = `${appTopics.length} topic${appTopics.length === 1 ? '' : 's'}`;
    rHead.append(rTitle, rCount);
    redCard.append(rHead);
    const list = document.createElement('ul');
    list.className = 'tse-list';
    for (const [name, binding] of appTopics) {
      const li = document.createElement('li');
      const uri = reducers.imports?.[binding.module] ?? binding.module;
      li.append(Object.assign(document.createElement('strong'), { textContent: name }), ` runs ${binding.module}${binding.export ? `#${binding.export}` : ''}`, Object.assign(document.createElement('code'), { textContent: `${String(uri).slice(0, 28)}…`, title: String(uri) }));
      list.append(li);
    }
    redCard.append(list);
    frag.append(redCard);

    if (!destroyed) container.replaceChildren(frag);
  }

  void refresh();
  const off = typeof session.onChange === 'function' ? session.onChange(() => void refresh()) : () => {};
  return Object.freeze({
    element: container,
    refresh,
    destroy() { destroyed = true; off(); container.remove(); },
  });
}
