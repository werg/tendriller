import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createTeam, deleteTeam, removeTeamMember } from '../src/teams';
import { pagePolicy } from '../src/access';
import { applyPageSessionRevocation, reconcilePageSessionRevocation, synchronizePageOwner } from '../src/page-session-revocation';
import { inDO } from './helpers';
import {deferred, interceptD1} from './helpers/scheduled-d1';

const disconnected = {...env,TENDRIL:{idFromName:(name:string)=>env.TENDRIL.idFromName(name),get:()=>({fetch:async()=>{throw Error('page object unavailable');}})}} as unknown as Env;

async function teamFixture() {
  const owner = crypto.randomUUID(), member = crypto.randomUUID();
  for (const id of [owner,member]) await env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at) VALUES(?,?)').bind(id,Date.now()).run();
  const team = await createTeam(env,owner,{slug:'revoke-'+crypto.randomUUID().slice(0,8)});
  await env.ACCOUNTS.prepare("INSERT INTO team_members(team_id,account_id,role,joined_at) VALUES(?,?,'admin',?)")
    .bind(team.id,member,Date.now()).run();
  const page = team.home_tendril_id!;
  await inDO(page,async t => {
    t.db.run("INSERT INTO guest_accounts(account_id,link_id,approved,created_at) VALUES(?,'__org__',1,?)",member,t.now());
    t.db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('before-removal',?,'guest',?)",member,t.now()+3600_000);
  });
  return {owner,member,team,page};
}

for (const action of ['remove','delete'] as const) it(`persists Team ${action} withdrawal when delivery fails, repairs on access, and ignores delayed duplicates`,async () => {
  const {owner,member,team,page} = await teamFixture();
  if (action === 'remove') await removeTeamMember(disconnected,owner,team.slug,member);
  else await deleteTeam(disconnected,owner,team.slug);
  const pending = await env.ACCOUNTS.prepare('SELECT id,token FROM page_session_revocations WHERE page_id=? AND account_id=?')
    .bind(page,member).first<{id:number;token:string}>();
  expect(pending).not.toBeNull();
  await inDO(page,async t => {
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).not.toBeNull();
    expect(await pagePolicy(t,member)).toBe('visitor');
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).toBeNull();
    // A genuinely new admission may now issue a new session. Older in-flight
    // reads and duplicate deliveries must not erase it after completing removal.
    t.db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('new-admission',?,'guest',?)",member,t.now()+3600_000);
    await applyPageSessionRevocation(t,member,{...pending!,owner_account:owner});
    expect(await reconcilePageSessionRevocation(t,member,pending!.token)).toBe(false);
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='new-admission'")).not.toBeNull();
  });
  expect(await env.ACCOUNTS.prepare('SELECT 1 FROM page_session_revocations WHERE page_id=? AND account_id=?').bind(page,member).first()).toBeNull();
});

const pendingRow = (page: string, member: string) =>
  env.ACCOUNTS.prepare('SELECT 1 FROM page_session_revocations WHERE page_id=? AND account_id=?').bind(page,member).first();

it('applies a removed member\'s withdrawal with one page read and acknowledges it with the Team change',async () => {
  const {owner,member,team,page} = await teamFixture();
  const statements: string[] = [];
  let restore = () => {};
  await inDO(page,t => { restore = interceptD1(t,async (_method,sql,_bindings,execute) => { statements.push(sql.replace(/\s+/gu,' ')); return execute(); }); });
  try { await removeTeamMember(env,owner,team.slug,member); } finally { restore(); }
  await inDO(page,t => {
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).toBeNull();
    expect(t.db.get(`page-session-revocation:${member}`,0)).toBeGreaterThan(0);
  });
  expect(await pendingRow(page,member)).toBeNull();
  // The withdrawal's own read, no page-policy read before it, and no acknowledgment of its own
  expect(statements.filter(sql => sql.includes('LEFT JOIN page_session_revocations'))).toHaveLength(1);
  expect(statements.filter(sql => sql.includes('AS visitor_active'))).toHaveLength(0);
  expect(statements.filter(sql => sql.startsWith('DELETE FROM page_session_revocations WHERE page_id=?'))).toHaveLength(0);
});

it('keeps a held page\'s Team withdrawal pending until its next access',async () => {
  const {owner,member,team,page} = await teamFixture();
  await inDO(page,t => { t.db.set('disabled',true); });
  await removeTeamMember(env,owner,team.slug,member);
  expect(await pendingRow(page,member)).not.toBeNull();
  await inDO(page,async t => {
    t.db.set('disabled',false);
    expect(await pagePolicy(t,member)).toBe('visitor');
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).toBeNull();
  });
  expect(await pendingRow(page,member)).toBeNull();
});

it('leaves an unapplied Team withdrawal pending for the page\'s next access',async () => {
  const {owner,member,team,page} = await teamFixture();
  let restore = () => {};
  await inDO(page,t => { restore = interceptD1(t,async (_method,sql,_bindings,execute) => {
    if (sql.includes('LEFT JOIN page_session_revocations')) throw Error('page read unavailable');
    return execute();
  }); });
  try { await removeTeamMember(env,owner,team.slug,member); } finally { restore(); }
  expect(await pendingRow(page,member)).not.toBeNull();
  await inDO(page,async t => {
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).not.toBeNull();
    expect(await pagePolicy(t,member)).toBe('visitor');
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).toBeNull();
  });
  expect(await pendingRow(page,member)).toBeNull();
});

it('hands physical page ownership to the surviving owner before issuing a new owner session',async () => {
  const {owner,member,team,page} = await teamFixture();
  await env.ACCOUNTS.prepare("UPDATE team_members SET role='owner' WHERE team_id=? AND account_id=?").bind(team.id,member).run();
  await inDO(page,async t => {
    t.db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('former-owner',?,'owner',?)",owner,t.now()+3600_000);
  });
  await removeTeamMember(disconnected,member,team.slug,owner);
  await inDO(page,async t => {
    // Claim/session performs this reconciliation even when the new owner has
    // no pending withdrawal of their own.
    expect(await reconcilePageSessionRevocation(t,member)).toBe(false);
    expect(t.db.get('owner_account',null)).toBe(member);
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='former-owner'")).toBeNull();
  });
  await deleteTeam(disconnected,member,team.slug);
  await inDO(page,async t => { expect(await pagePolicy(t,member)).toBe('active'); });
});

it('rolls back ownership and withdrawal when the database refuses removal of its last enduring owner',async () => {
  const {owner,team,page} = await teamFixture();
  await expect(removeTeamMember(env,owner,team.slug,owner)).rejects.toMatchObject({code:'last_team_owner'});
  expect(await env.ACCOUNTS.prepare('SELECT owner_account FROM tendrils WHERE id=?').bind(page).first('owner_account')).toBe(owner);
  expect(await env.ACCOUNTS.prepare('SELECT created_by_account FROM teams WHERE id=?').bind(team.id).first('created_by_account')).toBe(owner);
  expect(await env.ACCOUNTS.prepare('SELECT 1 FROM page_session_revocations WHERE page_id=?').bind(page).first()).toBeNull();
});

for (const stage of ['sessions','receipt'] as const) it(`rolls back the entire local withdrawal when its ${stage} write fails`, async () => {
  const {owner,member,team,page} = await teamFixture();
  await removeTeamMember(disconnected,owner,team.slug,member);
  const pending = await env.ACCOUNTS.prepare('SELECT id,token FROM page_session_revocations WHERE page_id=? AND account_id=?')
    .bind(page,member).first<{id:number;token:string}>();
  await inDO(page, async t => {
    const target = stage === 'sessions' ? 'BEFORE DELETE ON page_sessions' :
      "BEFORE INSERT ON meta WHEN NEW.k LIKE 'page-session-revocation:%'";
    t.db.run(`CREATE TRIGGER fail_withdrawal ${target} BEGIN SELECT RAISE(ABORT,'withdrawal_write_failed'); END`);
    try {
      await expect(applyPageSessionRevocation(t,member,{...pending!,owner_account:owner})).rejects.toThrow('withdrawal_write_failed');
    } finally {t.db.run('DROP TRIGGER fail_withdrawal');}
    expect(t.db.one("SELECT 1 FROM guest_accounts WHERE account_id=? AND link_id='__org__'",member)).not.toBeNull();
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).not.toBeNull();
    expect(t.db.get(`page-session-revocation:${member}`,0)).toBe(0);
    expect(await env.ACCOUNTS.prepare('SELECT token FROM page_session_revocations WHERE page_id=? AND account_id=?').bind(page,member).first('token')).toBe(pending!.token);
    expect(await reconcilePageSessionRevocation(t,member)).toBe(true);
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='before-removal'")).toBeNull();
  });
});

for (const route of ['policy','reconcile'] as const) it(`rejects stale ${route} reads after an A-to-B-to-A ownership change`, async () => {
  const {owner,member,page} = await teamFixture();
  await inDO(page, async t => {
    const started = deferred(), release = deferred();
    const restore = interceptD1(t, async (method, sql, _bindings, execute) => {
      const result = await execute();
      if (method === 'first' && (sql.includes('AS visitor_active') || sql.includes('LEFT JOIN page_session_revocations'))) {
        started.resolve(); await release.promise;
      }
      return result;
    });
    const work = route === 'policy' ? pagePolicy(t,owner) : reconcilePageSessionRevocation(t,owner);
    // Attach before releasing to avoid unhandled rejection on fail-closed paths.
    const result = work.then(value => ({value}),error => ({error}));
    try {
      await started.promise;
      synchronizePageOwner(t,member); synchronizePageOwner(t,owner);
      release.resolve();
      const settled = await result;
      if (route === 'policy') expect(settled).toEqual({value:'visitor'});
      else expect(settled).toMatchObject({error:{code:'page_ownership_changed'}});
      expect(t.db.get('owner_account',null)).toBe(owner);
    } finally {release.resolve(); await result; restore();}
  });
});

it('rolls back an ownership handoff if deletion of its previous owner sessions fails', async () => {
  const {owner,member,page} = await teamFixture();
  await inDO(page, t => {
    t.db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('owner-before',?,'owner',?)",owner,t.now()+3600_000);
    t.db.run("CREATE TRIGGER fail_owner_handoff BEFORE DELETE ON page_sessions WHEN OLD.role='owner' BEGIN SELECT RAISE(ABORT,'owner_handoff_failed'); END");
    try {expect(() => synchronizePageOwner(t,member)).toThrow('owner_handoff_failed');}
    finally {t.db.run('DROP TRIGGER fail_owner_handoff');}
    expect(t.db.get('owner_account',null)).toBe(owner);
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='owner-before'")).not.toBeNull();
  });
});

for (const lostAfterCommit of [false,true]) it(`retries withdrawal after ${lostAfterCommit?'lost acknowledgment':'failed acknowledgment'} without deleting a later admission`, async () => {
  const {owner,member,team,page} = await teamFixture();
  await removeTeamMember(disconnected,owner,team.slug,member);
  const pending = await env.ACCOUNTS.prepare('SELECT id,token FROM page_session_revocations WHERE page_id=? AND account_id=?')
    .bind(page,member).first<{id:number;token:string}>();
  await inDO(page, async t => {
    const restore = interceptD1(t, async (method,sql,_bindings,execute) => {
      if (method === 'run' && sql.includes('DELETE FROM page_session_revocations')) {
        if (lostAfterCommit) await execute();
        throw Error('acknowledgment unavailable');
      }
      return execute();
    });
    try {await expect(applyPageSessionRevocation(t,member,{...pending!,owner_account:owner})).rejects.toThrow('acknowledgment unavailable');}
    finally {restore();}
    expect(t.db.get(`page-session-revocation:${member}`,0)).toBe(pending!.id);
    t.db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('after-withdrawal',?,'guest',?)",member,t.now()+3600_000);
    t.db.clearCache();
    await reconcilePageSessionRevocation(t,member);
    expect(t.db.one("SELECT 1 FROM page_sessions WHERE hash='after-withdrawal'")).not.toBeNull();
    expect(await env.ACCOUNTS.prepare('SELECT 1 FROM page_session_revocations WHERE page_id=? AND account_id=?').bind(page,member).first()).toBeNull();
  });
});

for (const route of ['policy','reconcile'] as const) it(`preserves a valid ${route} read through unrelated metadata persistence and cache eviction`, async () => {
  const {owner,page} = await teamFixture();
  await inDO(page, async t => {
    const started = deferred(), release = deferred();
    const restore = interceptD1(t, async (method, sql, _bindings, execute) => {
      const result = await execute();
      if (method === 'first' && (sql.includes('AS visitor_active') || sql.includes('LEFT JOIN page_session_revocations'))) {
        started.resolve(); await release.promise;
      }
      return result;
    });
    const work = route === 'policy' ? pagePolicy(t,owner) : reconcilePageSessionRevocation(t,owner);
    try {
      await started.promise;
      // Actual control-replica maintenance writes raw meta SQL. LRU pressure
      // and an explicit cache reset must also remain authorization-neutral.
      t.db.set('control_replica_part:0','checkpoint');
      t.db.run("DELETE FROM meta WHERE k LIKE 'control_replica_part:%'");
      for (let n=0; n<300; n++) t.db.cached(`unrelated-${n}`,()=>n,['log_store']);
      t.db.clearCache();
      release.resolve();
      expect(await work).toBe(route === 'policy' ? 'active' : false);
    } finally {release.resolve(); await work.catch(()=>{}); restore();}
  });
});

it('fences raw metadata A-to-B-to-A writes independently of read-cache residency', async () => {
  const {owner,member,page} = await teamFixture();
  await inDO(page, t => {
    const before = t.db.fenceMeta('owner_account');
    t.db.run('UPDATE meta SET v=? WHERE k=?',JSON.stringify(member),'owner_account');
    t.db.clearCache();
    t.db.run('UPDATE meta SET v=? WHERE k=?',JSON.stringify(owner),'owner_account');
    expect(before()).toBe(false);
    const current = t.db.fenceMeta('owner_account');
    t.db.run("DELETE FROM meta WHERE k LIKE 'control_replica_part:%'");
    t.db.clearCache();
    expect(current()).toBe(true);
  });
});
