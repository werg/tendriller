import type { openBrowserOwner } from '@tendriller/core/browser-owner';

/** One row of the `procs` tree. */
interface ProcRow {
  pid: string;
  parentPid?: string;
  status: string;
  waitReason?: string;
  step?: number;
  openFds?: unknown;
  fuelUsed?: number;
  maxFuel?: number;
  nextDeadlineMs?: number;
  exitCode?: number;
}

type ProcSession = Pick<Awaited<ReturnType<typeof openBrowserOwner>>['session'], 'command'>;

// Re-render the live tree without losing a local draft or silently retargeting it.
export function mountProcesses(root: HTMLElement, session: ProcSession) {
  const el = (name: string) => root.querySelector('[data-proc="' + name + '"]') as PageElement;
  const form = el('controls');
  const pid = el('pid') as HTMLSelectElement;
  const action = el('action') as HTMLSelectElement;
  const value = el('value') as HTMLInputElement;
  let busy = false;
  const terminal = (p: ProcRow) => p.status === 'exited' || p.status === 'killed';
  const updateForm = () => {
    value.hidden = action.value === 'signal';
    value.required = !value.hidden;
    value.maxLength = action.value === 'fork' ? 64 : 4096;
    value.placeholder = action.value === 'fork' ? 'New child PID' : 'Message';
    value.setAttribute('aria-label', value.placeholder);
    el('signal').hidden = !value.hidden;
    el('send').disabled = busy || !pid.value;
  };
  action.onchange = () => { value.value = ''; updateForm(); };
  pid.onchange = () => { value.value = ''; updateForm(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || !pid.value) return;
    const command = action.value;
    const input: { pid: string; childPid?: string; data?: string; kind?: string; step?: boolean; signal?: string } = { pid: pid.value };
    if (command === 'fork') {
      if (!/^[A-Za-z0-9._-]{1,64}$/u.test(value.value)) {
        el('status').textContent = 'Use a PID of 1–64 letters, digits, dots, underscores or dashes.';
        return;
      }
      input.childPid = value.value;
    } else if (command === 'deliver') {
      input.data = value.value;
      input.kind = 'message';
      input.step = true;
    } else {
      input.signal = el('signal').value;
    }
    busy = true;
    updateForm();
    el('status').textContent = 'Submitting…';
    const submitted = value.value;
    try {
      const op = await session.command('proc_' + command, input, { operationId: 'proc.' + crypto.randomUUID() });
      const result = await op.materialized();
      if (result.outcome !== 'accepted') throw Error(result.rejectionCode || 'refused');
      if (pid.value === input.pid && value.value === submitted) value.value = '';
      el('status').textContent = command + ' accepted for ' + input.pid;
    } catch (error) {
      el('status').textContent = (error as Error).message;
    } finally {
      busy = false;
      updateForm();
    }
  };
  return (rows: ProcRow[] | null | undefined, member: boolean) => {
    root.hidden = !Array.isArray(rows);
    if (!rows || root.hidden) return;
    const selected = pid.value;
    const byId = new Map(rows.map(p => [p.pid, p]));
    const options = [new Option('Select PID', '')];
    const children = rows.map(p => {
      if (!terminal(p)) options.push(new Option(p.pid, p.pid));
      const line = document.createElement('li');
      const depth = new Set([p.pid]);
      let parent = p.parentPid;
      while (parent !== undefined && byId.has(parent) && !depth.has(parent)) {
        depth.add(parent);
        parent = byId.get(parent)?.parentPid;
      }
      line.style.paddingInlineStart = Math.min(depth.size - 1, 6) + 'rem';
      const deadline = new Date(p.nextDeadlineMs ?? NaN);
      const label = document.createElement('strong');
      label.textContent = p.pid + (p.parentPid ? ' ← ' + p.parentPid : '');
      const fds = Array.isArray(p.openFds) ? p.openFds.join(', ') || 'none' : '—';
      line.append(label, ' · ' + [p.status, p.waitReason, 'step ' + p.step, 'FDs ' + fds,
        'fuel ' + (p.fuelUsed ?? '—') + ' / ' + (p.maxFuel ?? '—'),
        Number.isSafeInteger(p.nextDeadlineMs) && Number.isFinite(+deadline) ? deadline.toISOString() : null,
        Number.isInteger(p.exitCode) ? 'exit ' + p.exitCode : null,
      ].filter(Boolean).join(' · '));
      return line;
    });
    el('tree').replaceChildren(...children);
    el('empty').hidden = rows.length !== 0;
    form.hidden = !member || options.length === 1;
    if (options.length !== pid.length || options.some((option, i) => option.value !== pid.options[i]?.value)) {
      pid.replaceChildren(...options);
      pid.value = selected;
      if (pid.value !== selected) value.value = '';
    }
    updateForm();
  };
}
