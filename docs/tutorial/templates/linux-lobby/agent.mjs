import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

export { definition, imports, topics };

const POLL_MS = 3_000;
const STATUS_MS = 30_000;

/**
 * The lobby's host. It runs in the agent program that also hosts the machines: for each request it
 * creates a `linux-sandbox` page (or forks the listed machine's page, which copies its /mnt files),
 * gives it a public writer invite capped at the requested seats, and announces the machine with
 * that join link. Every half minute it reports each machine's taken seats from its page's members.
 *
 * It drives the `tendril` CLI in this workspace, so the same `tendril agent run` picks the new
 * pages up; run it with `TENDRIL_SANDBOX_AUTO_HOST=1` (and `TENDRIL_SANDBOX_DESKTOP=1` for
 * desktops) so it boots their machines.
 */
export async function openPage(context) {
  const owner = await openNativePage(context, { definition, imports, topics });
  const session = owner.session;
  const instance = await readFile(join(context.workspace, 'pages', context.page.slug, 'instance.json'), 'utf8').then(JSON.parse, () => null);
  const params = instance?.params ?? {};
  const maxSeats = Number.isInteger(Number(params.maxSeats)) ? Number(params.maxSeats) : 6;
  const maxMachines = Number.isInteger(Number(params.maxMachines)) ? Number(params.maxMachines) : 8;
  const working = new Set();
  let stopped = false, lastStatus = 0, queue = Promise.resolve();

  const tendril = async (...args) => {
    const sea = process.env.TENDRILLER_SEA === '1' || /[/\\]tendril(?:-[^/\\]+)?(?:\.exe)?$/iu.test(process.execPath);
    const cli = process.env.TENDRIL_CLI || (sea ? null : process.argv[1]);
    const argv = [...(cli ? [cli] : []), ...args, '--workspace', context.workspace, '--timeout', '600'];
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    let result = null;
    // The CLI prints its result on stdout and a failure as JSON on stderr
    for (const line of `${out.stdout}\n${out.stderr}`.trim().split('\n').reverse()) {
      try { result = JSON.parse(line); break; } catch {}
    }
    if (out.code !== 0 || !result || result.error) {
      const error = new Error(result?.error?.message ?? (out.stderr.trim().split('\n').at(-1) || `tendril ${args[0]} ${args[1]} failed`));
      error.code = result?.error?.code ?? 'tendril_failed';
      throw error;
    }
    return result;
  };
  const command = (name, input, key) => session.command(name, input, { operationId: `${name}-${key}` });
  const state = async () => (await session.query('state', null)).value ?? { machines: [], requests: [] };

  async function fulfil(request, machines) {
    const slug = `m-${createHash('sha256').update(request.id).digest('hex').slice(0, 10)}`;
    const seats = Math.min(request.seats, maxSeats);
    try {
      if (machines.length >= maxMachines) throw Object.assign(new Error(`The lobby runs at most ${maxMachines} machines`), { code: 'lobby_full' });
      const source = request.copyOf ? machines.find(m => m.slug === request.copyOf) : null;
      if (request.copyOf && !source) throw Object.assign(new Error('That machine is gone'), { code: 'unknown_machine' });
      const created = source
        ? await tendril('page', 'fork', source.slug, slug, '--name', request.title, '--agent-handle', slug)
        : await tendril('page', 'new', slug, '--template', 'linux-sandbox', '--param', `title=${request.title}`, '--agent-handle', slug);
      const pageUrl = created.page_url ?? created.pageUrl ?? (await tendril('page', 'show', slug)).page_url;
      const invite = await tendril('page', 'invite', slug, '--public', '--max', String(seats), '--role', 'writer');
      await command('announceMachine', {
        requestId: request.id, slug, title: request.title, pageUrl, joinUrl: invite.link, seats,
        ...(source ? { copyOf: source.slug } : {}),
      }, slug);
      context.report({ lobby: 'machine_announced', slug, seats, copyOf: source?.slug ?? null });
    } catch (error) {
      context.report({ lobby: 'request_failed', request: request.id, code: error.code, message: error.message });
      // Everyone reads the lobby: it says what went wrong in its own words, never the host's details
      const reason = error.code === 'lobby_full' ? error.message
        : error.code === 'unknown_machine' ? 'the machine to copy is gone'
        : 'its host could not start it; try again';
      await command('failRequest', { requestId: request.id, reason }, request.id).catch(() => {});
    }
  }

  /** A machine's taken seats: the uses of its public join link, the count its page log caps. */
  async function usedSeats(slug) {
    const devices = await tendril('page', 'devices', slug);
    return (devices.invites ?? [])
      .filter(invite => invite.binding?.kind === 'public' && !invite.revoked)
      .reduce((sum, invite) => sum + (Number(invite.redemptions) || 0), 0);
  }

  async function tick() {
    const { machines, requests } = await state();
    for (const request of requests) {
      if (request.status !== 'pending' || working.has(request.id)) continue;
      working.add(request.id);
      // One at a time: creating a page and its invite each open this workspace's stores
      queue = queue.then(() => fulfil(request, machines)).finally(() => working.delete(request.id));
    }
    if (Date.now() - lastStatus < STATUS_MS) return;
    lastStatus = Date.now();
    for (const machine of machines) {
      try {
        const used = await usedSeats(machine.slug);
        if (used !== machine.used || Date.now() - machine.seenAt > 4 * STATUS_MS) {
          await command('machineStatus', { slug: machine.slug, used, online: true }, `${machine.slug}-${used}-${Math.floor(Date.now() / STATUS_MS)}`);
        }
      } catch (error) {
        context.report({ lobby: 'status_failed', slug: machine.slug, code: error.code });
      }
    }
  }

  void (async () => {
    while (!stopped && !context.signal?.aborted) {
      try { await tick(); } catch (error) { context.report({ lobby: 'tick_failed', code: error?.code, message: error?.message }); }
      await new Promise(r => setTimeout(r, POLL_MS));
    }
  })();
  context.report({ lobby: 'hosting' });

  return {
    ...owner,
    close: async () => {
      stopped = true;
      await owner.close();
    },
  };
}
