// A preference of the input's author. It never grants access or changes
// transaction admission. Other replicas follow the signed order as usual.
/** @typedef {{ access?: string, paranoid?: boolean }} RebaseAdmission */
/** @param {{ preference?: string, admission?: RebaseAdmission | null, demo?: boolean }} choice */
export function highTrust({preference='auto',admission,demo=false}) {
  if (preference==='ordered') return true;
  if (preference!=='auto' || admission?.paranoid) return false;
  return demo || admission?.access==='private';
}

/**
 * @param {HTMLSelectElement} select
 * @param {HTMLElement} description
 * @param {Pick<Storage, 'getItem' | 'setItem'> | null | undefined} storage
 * @param {string} applicationId
 * @param {boolean} [demo]
 */
export function rebasePreference(select,description,storage,applicationId,demo) {
  const key='desktop.rebase.'+applicationId;
  /** @type {RebaseAdmission | null | undefined} */
  let admission;
  try {
    const saved=storage?.getItem(key);
    if(saved && ['ordered','strict'].includes(saved))select.value=saved;
  } catch {}
  const enabled=()=>highTrust({preference:select.value,admission,demo});
  function render(){
    description.textContent=enabled()
      ? 'High trust · Retry your input on the latest state. Order can change the result.'
      : 'Strict · Hold conflicting edits for review. Independent edits can still merge.';
  }
  select.onchange=()=>{
    try {storage?.setItem(key,select.value)} catch {}
    render();
  };
  render();
  return {enabled,update(/** @type {RebaseAdmission | null | undefined} */ value){admission=value;render()}};
}

// A retained, linear path is necessary even when the operations need not
// commute. Never resurrect a command from a discarded timeline.
/**
 * @template {{ id: string, parent?: string | null }} P
 * @param {P[]} entries
 * @param {string | null | undefined} base
 */
export function intervening(entries,base) {
  const i=entries.findIndex(p=>p.id===base);
  if(!base || i<0 || i===entries.length-1)return null;
  const path=entries.slice(i+1);
  return path.every((p,j)=>p.parent===entries[i+j].id)?path:null;
}
