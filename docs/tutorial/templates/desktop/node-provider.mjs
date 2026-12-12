import { executionDriver } from '@tendriller/kit/helpers/execution-provider';
import { stepExperiments } from './step-grants.mjs';
import { submitStep, stepLearning } from './step-program.mjs';

export async function offerNodeProvider({ session, id, build, onError = console.error }) {
  const client = crypto.randomUUID();
  let active = true,
    ready = false;
  const mine = (peer) => peer?.author === session.publicKeyHex && peer.client === client;
  const read = async () => (await session.query('wm', { query: 'wm', arguments: {} })).windows[id];
  const initial = await read();
  if (!initial?.pkg || initial.build !== build)
    throw Error('Provider requires the exact window and package digest.');

  async function change(w, mode) {
    const args = { id, client, build, epoch: w.execution.epoch, mode };
    const op = await session.submit({
      domain: 'os',
      operationId: 'provider.' + client + '.' + mode + '.' + args.epoch,
      updates: [{ topic: 'wm', command: 'setProvider', input: { command: 'setProvider', arguments: args } }],
    });
    const result = await op.finalized();
    if (result.outcome !== 'accepted') throw Error(result.rejectionCode || 'Provider refused.');
  }
  const learning = stepLearning({ session, client, author:session.publicKeyHex,
    compare:stepExperiments(session), onError, live:()=>active });
  const driver = executionDriver({
    mine,
    onError,
    dispatch: (snapshot, pending) => submitStep(session, snapshot, client, pending.args, { request:pending.id }),
  });
  let scanning = false,
    dirty = false;
  async function scan() {
    dirty = true;
    if (!active || scanning || !ready) return;
    scanning = true;
    try {
      while (active && dirty) {
        dirty = false;
        const current = await read();
        if (!active) return;
        if (
          !current?.pkg ||
          current.build !== build ||
          !(mine(current.execution.offer) || mine(current.execution.runner))
        ) {
          stop();
          return;
        }
        learning.update(current);
        driver.update(current, current.points.at(-1)?.id ?? null, true);
      }
    } catch (e) {
      if (active) onError(e);
    } finally {
      scanning = false;
    }
  }
  const unsubscribe = session.onChange(() => void scan());
  function stop() {
    active = false;
    learning.close();
    driver.close();
    unsubscribe();
  }
  try {
    await change(initial, 'offer');
    ready = true;
    await scan();
  } catch (e) {
    stop();
    throw e;
  }
  return {
    client,
    scan,
    flush: learning.flush,
    async close() {
      if (!active) return;
      stop();
      const w = await read();
      if (w?.build === build && (mine(w.execution.runner) || mine(w.execution.offer)))
        await change(w, 'release');
    },
  };
}
