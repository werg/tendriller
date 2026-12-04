import {env} from 'cloudflare:workers';
import {expect, it} from 'vitest';
import {recordControlMirror, syncControlMirror} from '../src/control-mirror';
import {createTestPage} from './public-fixture';
import {inDO} from './helpers';
import {deferred, interceptD1} from './helpers/scheduled-d1';

it('an older public-read write cannot reopen edge serving after a newer withdrawal is acknowledged', async () => {
  const page = await createTestPage();
  const {id} = await (await page.api('GET','')).json() as {id:string};
  await inDO(id, async t => {
    const started = deferred(), release = deferred();
    let first = true;
    const restore = interceptD1(t, async (method, sql, _bindings, execute) => {
      if (method === 'run' && sql.startsWith('UPDATE tendrils SET open_readers') && first) {
        first = false; started.resolve(); await release.promise;
      }
      return execute();
    });
    let old: Promise<void> | undefined;
    try {
      t.transaction(() => recordControlMirror(t,{openReaders:true,privateLog:false,paranoid:false}));
      old = syncControlMirror(t); await started.promise;
      t.transaction(() => recordControlMirror(t,{openReaders:false,privateLog:false,paranoid:true}));
      await syncControlMirror(t);
      release.resolve(); await old;
      expect(await env.ACCOUNTS.prepare('SELECT open_readers FROM tendrils WHERE id=?').bind(id).first('open_readers')).toBe(0);
      expect(t.db.get('control_mirror_wanted',null)).toBeNull();
    } finally { release.resolve(); await old; restore(); }
  });
});

it('records and rolls back the delivery intent with its control transaction', async () => {
  const page = await createTestPage();
  const {id} = await (await page.api('GET','')).json() as {id:string};
  await inDO(id, async t => {
    const before = t.db.get('control_mirror_revision',0);
    expect(() => t.transaction(() => {
      recordControlMirror(t,{openReaders:true,privateLog:false,paranoid:false});
      throw Error('abort control transaction');
    })).toThrow('abort control transaction');
    expect(t.db.get('control_mirror_revision',0)).toBe(before);
    expect(t.db.get('control_mirror_wanted',null)).toBeNull();
    await syncControlMirror(t);
    expect(await env.ACCOUNTS.prepare('SELECT control_mirror_revision FROM tendrils WHERE id=?').bind(id).first('control_mirror_revision')).toBe(0);
  });
});

it('recovers a lost acknowledgment after real DO restart and fences a surviving old write', async () => {
  const page = await createTestPage();
  const {id} = await (await page.api('GET','')).json() as {id:string};
  let replay!: () => Promise<unknown>;
  await inDO(id, async t => {
    t.transaction(() => recordControlMirror(t,{openReaders:true,privateLog:false,paranoid:false}));
    const restore = interceptD1(t, async (method, sql, _bindings, execute) => {
      if (method === 'run' && sql.includes('control_mirror_revision')) {
        replay = execute;
        await execute(); throw Error('lost D1 acknowledgment');
      }
      return execute();
    });
    try { await syncControlMirror(t); } finally {restore();}
    expect(t.db.get('control_mirror_wanted',null)).toMatchObject({revision:1});
  });
  await page.restart();
  await inDO(id, async t => {
    expect(t.db.get('control_mirror_wanted',null)).toMatchObject({revision:1});
    t.transaction(() => recordControlMirror(t,{openReaders:false,privateLog:false,paranoid:true}));
    await syncControlMirror(t);
    await replay();
    expect(await env.ACCOUNTS.prepare('SELECT open_readers,paranoid,control_mirror_revision FROM tendrils WHERE id=?').bind(id).first())
      .toMatchObject({open_readers:0,paranoid:1,control_mirror_revision:2});
    expect(t.db.get('control_mirror_wanted',null)).toBeNull();
  });
});

for (const stage of ['confirmed','retire'] as const) it(`retries when the local ${stage} acknowledgment write fails after D1 committed`, async () => {
  const page = await createTestPage();
  const {id} = await (await page.api('GET','')).json() as {id:string};
  await inDO(id, async t => {
    t.transaction(() => recordControlMirror(t,{openReaders:false,privateLog:false,paranoid:true}));
    const target = stage === 'confirmed' ? "BEFORE INSERT ON meta WHEN NEW.k='control_mirror_confirmed'" :
      "BEFORE DELETE ON meta WHEN OLD.k='control_mirror_wanted'";
    t.db.run(`CREATE TRIGGER fail_mirror_ack ${target} BEGIN SELECT RAISE(ABORT,'mirror_ack_failed'); END`);
    try {await syncControlMirror(t);} finally {t.db.run('DROP TRIGGER fail_mirror_ack');}
    expect(await env.ACCOUNTS.prepare('SELECT control_mirror_revision FROM tendrils WHERE id=?').bind(id).first('control_mirror_revision')).toBe(1);
    expect(t.db.get('control_mirror_wanted',null)).toMatchObject({revision:1});
    expect(t.db.get('control_mirror_confirmed',null)).toBeNull();
    await syncControlMirror(t);
    expect(t.db.get('control_mirror_wanted',null)).toBeNull();
    expect(t.db.get('control_mirror_confirmed',null)).toMatchObject({revision:1});
  });
});
