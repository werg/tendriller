// Hot-swappable custom facet canvas inside Project Hub.
// Agents can update this module (or publish additional facets/*.mjs) to serve rich bespoke
// interactive visualizations without rebuilding or reloading the page.
/** @param {HTMLElement} container */
export function mount(container) {
  const box = document.createElement('div');
  box.style.cssText = 'padding:18px;border-radius:12px;border:1px dashed var(--ds-line-strong);color:var(--ds-muted);font-size:.9rem;line-height:1.5';
  box.textContent = 'Hot-swappable live facet slot — agents can publish bespoke interactive views to facets/stage.mjs (or publish per-conversation UI branches via git push -o publish) while sharing this project database.';
  container.replaceChildren(box);
  return { unmount() { box.remove(); } };
}
