// Binding diagnostics for an application participant. Read only the state it already
// holds; a public control registry is not a complete inventory on a private log.
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;

async function topicState(reader, topic) {
  try { return record(await reader.topic(topic)); }
  catch { return null; }
}

/** Return the topics known to be unbound, or [] if none can safely be reported. */
export async function missingReducerBindings(backend, topics) {
  let view;
  try { view = await backend?.readView?.(); } catch { /* portable backends may only expose topic() */ }
  try {
    const reader = typeof view?.topic === 'function' ? view : backend;
    if (typeof reader?.topic !== 'function') return [];
    const publicTopics = record((await topicState(reader, '$reducers'))?.topics);
    if (!publicTopics) return [];
    let missing = topics.filter(name => !Object.hasOwn(publicTopics, name));
    if (!missing.length || backend.genesis?.privateLog === false) return missing;

    const groups = record((await topicState(reader, '$keys'))?.groups);
    if (!groups) return []; // The public registry alone does not establish completeness.
    const defaults = record((await topicState(reader, 'chronolog.reducers.default'))?.topics);
    missing = missing.filter(name => !defaults || !Object.hasOwn(defaults, name));
    let incomplete = Object.hasOwn(groups, 'default') && !defaults;
    for (const group of Object.keys(groups)) {
      if (!missing.length) break;
      if (group === 'default') continue;
      const bindings = record((await topicState(reader, `chronolog.reducers.${group}`))?.topics);
      if (!bindings) { incomplete = true; continue; }
      // A named registry binds qualified topic names. A bare name (or a name qualified
      // for a different group) here is not a binding for the application's plain name.
      missing = missing.filter(name => !Object.hasOwn(bindings, `g.${group}.${name}`));
    }
    return incomplete ? [] : missing;
  } finally {
    try { await view?.release?.(); } catch { /* an already-released view needs no further cleanup */ }
  }
}
