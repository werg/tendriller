// Exercise the shared job path without the browser's terminal or speculative previews.
import assert from 'node:assert/strict';
import { roomProcessPermissions } from '../../docs/tutorial/shared/helpers/proc-operation.mjs';

export const command = (topic, command, args) => ({ topic, command, input: { command, arguments: args } });

export async function terminalJob({ s, id, measure }, appName) {
  const pid = appName + '-' + crypto.randomUUID().slice(0, 8);
  const topic = 'os/desktop';
  const permissions = roomProcessPermissions((await s.extensions.call('admission.state', [])).guests);
  const stdin = data => command('procs', 'deliver', { pid, kind: 'stdin', data, step: true });
  let step = 0;
  async function send(name, updates, expected, check) {
    const next = step + 1;
    return measure({
      name: appName + '-' + name,
      wait: observers => observers.waitProc(pid, next, expected),
      submit: operationId => s.submit({ domain: 'os', operationId, authorTimeMs: Date.now(), attest: true, updates }),
      verify: async () => {
        const proc = await s.query('procs', { query: 'get', arguments: { pid } });
        assert.equal(proc.step, next, name + ' process step');
        assert.equal(proc.status, name === 'exit' ? 'exited' : 'waiting');
        assert.match(proc.stdout, expected);
        await check?.(proc);
        step = proc.step;
        return { pid, step, status: proc.status };
      },
    });
  }
  const launch = (args, expected) => send('launch', [
    { topic, command: 'exec', input: { command: { argv: [appName, ...args], cwd: '/mnt/shared' },
      pid, tty: { cols: 100, rows: 24 }, permissions } },
    command('procs', 'applyFrom', { topic }),
    command('wm', 'openWindow', { id, title: 'Terminal benchmark', kind: 'terminal', pid, appName }),
  ], expected);
  return { pid, launch, stdin, send };
}

// A cooked Python REPL sees whole submitted lines. Check state retention and
// recovery after a real exception, including the new prompt at the stream tail.
export async function pythonRepl(options) {
  const {launch,stdin,send}=await terminalJob(options,'python');
  await launch([],/Python 3\.[\s\S]*>>> $/);
  await send('store',[stdin('n=7\r')],/n=7\r*\n>>> $/);
  await send('error',[stdin('1/0\r')],/ZeroDivisionError(?:\x1b\[0m)?: (?:\x1b\[[0-9;]+m)?division by zero(?:\x1b\[0m)?\r*\n>>> $/);
  await send('recover',[stdin('n*6\r')],/n\*6\r*\n42\r*\n>>> $/);
  await send('exit',[stdin('exit()\r')],/exit\(\)\r*\n$/,proc=>assert.equal(proc.exitCode,0));
}
