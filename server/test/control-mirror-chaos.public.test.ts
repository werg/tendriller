import {env} from 'cloudflare:workers';
import {expect, it} from 'vitest';
import {recordControlMirror, syncControlMirror, type ControlMirrorValues} from '../src/control-mirror';
import {createTestPage} from './public-fixture';
import {inDO} from './helpers';
import {deferred, interceptD1} from './helpers/scheduled-d1';
import {createRng} from '../../test/chaos/prng.mjs';

// The oracle is a committed-intent history and a set of delivered revisions,
// independent of the SQL fence and the production acknowledgment predicate.
const policies: ControlMirrorValues[] = Array.from({length:8},(_,bits) => ({
  openReaders:Boolean(bits & 1), privateLog:Boolean(bits & 2), paranoid:Boolean(bits & 4),
}));
interface Job {revision:number; execute:()=>Promise<unknown>; result:ReturnType<typeof deferred<unknown>>; work?:Promise<void>}

for (const seed of [0,1,7,31,255,0xc0ffee,0xdeadbeef,0xffffffff]) it(`control mirror chaos converges after reordering, loss, duplicates and rollback; seed=${seed}`, async () => {
  const page = await createTestPage();
  const {id} = await (await page.api('GET','')).json() as {id:string};
  await inDO(id, async t => {
    const rng = createRng(seed), jobs: Job[] = [], delivered = new Set<number>();
    const history = new Map<number,ControlMirrorValues>();
    let desired: ControlMirrorValues | undefined, revision = 0;
    const read = () => env.ACCOUNTS.prepare('SELECT open_readers,private_log,paranoid,control_mirror_revision FROM tendrils WHERE id=?').bind(id).first<Record<string,number>>();
    const initial = await read();
    const restore = interceptD1(t, async (method, sql, bindings, execute) => {
      if (method !== 'run' || !sql.includes('control_mirror_revision')) return execute();
      const result = deferred<unknown>();
      jobs.push({revision:Number(bindings[3]), execute, result});
      return result.promise;
    });
    const start = () => {
      const before = jobs.length, work = syncControlMirror(t);
      if (jobs.length > before) jobs.at(-1)!.work = work;
      return jobs.length > before ? undefined : work;
    };
    const finish = async (index: number, mode: 'deliver'|'fail'|'lost-ack') => {
      const [job] = jobs.splice(index,1);
      if (mode === 'fail') job!.result.reject(Error('injected unavailable D1'));
      else {
        const result = await job!.execute(); delivered.add(job!.revision);
        if (mode === 'lost-ack') job!.result.reject(Error('injected lost acknowledgment'));
        else job!.result.resolve(result);
      }
      await job!.work;
    };
    try {
      for (let step=0; step<40; step++) {
        const action = rng.int(0,6);
        if (action <= 2) {
          const policy = rng.pick(policies), abort = action === 2;
          try {t.transaction(() => {
            recordControlMirror(t,policy);
            if (abort) throw Error('injected transaction abort');
          });} catch(error) {if (!abort) throw error;}
          if (!abort && JSON.stringify(desired) !== JSON.stringify(policy)) {
            desired = policy; history.set(++revision,policy);
          }
        } else if (action === 3) await start(); // Includes duplicate sends.
        else if (action === 4) t.db.clearCache(); // Lose all volatile metadata.
        else if (jobs.length) await finish(rng.int(0,jobs.length-1), action === 5 ? 'deliver' : rng.pick(['fail','lost-ack'] as const));
        const remote = Math.max(0,...delivered), row = await read();
        expect(row!.control_mirror_revision,`seed=${seed} step=${step}`).toBe(remote);
        if (remote === 0) expect(row).toEqual(initial);
        else {
          const policy = history.get(remote)!;
          expect(row).toMatchObject({open_readers:Number(policy.openReaders),private_log:Number(policy.privateLog),paranoid:Number(policy.paranoid)});
        }
        const confirmed = t.db.get<{revision:number}|null>('control_mirror_confirmed',null)?.revision ?? 0;
        expect(remote).toBeGreaterThanOrEqual(confirmed);
        if (confirmed < revision) expect(t.db.get('control_mirror_wanted',null)).toMatchObject({revision});
        expect(t.db.get('control_mirror_revision',0)).toBe(revision);
      }
      // Heal the network. Finite queued work plus fair delivery must converge.
      while (jobs.length) await finish(rng.int(0,jobs.length-1),'deliver');
      await start();
      while (jobs.length) await finish(0,'deliver');
      expect((await read())!.control_mirror_revision).toBe(revision);
      expect(t.db.get('control_mirror_wanted',null)).toBeNull();
      expect(t.db.get('control_mirror_retry_at',null)).toBeNull();
    } finally {
      for (const job of jobs) job.result.reject(Error('fixture cleanup'));
      await Promise.all(jobs.map(job => job.work)); restore();
    }
  });
});


it('mirrors all 64 flag transitions, including independent changes and exact duplicates', async () => {
  const page = await createTestPage();
  const {id} = await (await page.api('GET','')).json() as {id:string};
  await inDO(id, async t => {
    let desired: ControlMirrorValues | undefined, revision = 0;
    for (const before of policies) for (const after of policies) {
      for (const values of [before,after]) {
        t.transaction(() => recordControlMirror(t,values));
        if (JSON.stringify(desired) !== JSON.stringify(values)) {desired = values; revision++;}
        await syncControlMirror(t);
        expect(await env.ACCOUNTS.prepare('SELECT open_readers,private_log,paranoid,control_mirror_revision FROM tendrils WHERE id=?').bind(id).first())
          .toMatchObject({open_readers:Number(values.openReaders),private_log:Number(values.privateLog),paranoid:Number(values.paranoid),control_mirror_revision:revision});
        expect(t.db.get('control_mirror_wanted',null)).toBeNull();
      }
    }
  });
});
