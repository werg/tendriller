// A preference of the input's author. It never grants access or changes
// transaction admission. Other replicas follow the signed order as usual.
export interface RebaseAdmission {
  access?: string;
  paranoid?: boolean;
}

export function highTrust({
  preference = 'auto',
  admission,
  demo = false,
}: {
  preference?: string;
  admission?: RebaseAdmission | null;
  demo?: boolean;
}) {
  if (preference === 'ordered') return true;
  if (preference !== 'auto' || admission?.paranoid) return false;
  return demo || admission?.access === 'private';
}

export function rebasePreference(
  select: HTMLSelectElement,
  description: HTMLElement,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  applicationId: string,
  demo?: boolean,
) {
  const key = 'desktop.rebase.' + applicationId;
  let admission: RebaseAdmission | null | undefined;
  try {
    const saved = storage?.getItem(key);
    if (saved && ['ordered', 'strict'].includes(saved)) select.value = saved;
  } catch {}
  const enabled = () => highTrust({ preference: select.value, admission, demo });
  function render() {
    description.textContent = enabled()
      ? 'High trust · Retry your input on the latest state. Order can change the result.'
      : 'Strict · Hold conflicting edits for review. Independent edits can still merge.';
  }
  select.onchange = () => {
    try { storage?.setItem(key, select.value); } catch {}
    render();
  };
  render();
  return {
    enabled,
    update(value: RebaseAdmission | null | undefined) {
      admission = value;
      render();
    },
  };
}

// A retained, linear path is necessary even when the operations need not
// commute. Never resurrect a command from a discarded timeline.
export function intervening<P extends { id: string; parent?: string | null }>(
  entries: P[],
  base: string | null | undefined,
) {
  const i = entries.findIndex(p => p.id === base);
  if (!base || i < 0 || i === entries.length - 1) return null;
  const path = entries.slice(i + 1);
  return path.every((p, j) => p.parent === entries[i + j]?.id) ? path : null;
}
