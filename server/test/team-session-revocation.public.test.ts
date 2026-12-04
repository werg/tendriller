import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createTeam, deleteTeam, removeTeamMember } from '../src/teams';
import { pagePolicy } from '../src/access';
import { applyPageSessionRevocation, reconcilePageSessionRevocation } from '../src/page-session-revocation';
import { inDO } from './helpers';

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
