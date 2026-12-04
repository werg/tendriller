import { it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { acceptTeamInvite, removeTeamMember, upsertTeamMember } from '../src/teams';
import { req } from './helpers';
import { sha256Hex } from '../src/ids';

async function fixture() {
  const owner=crypto.randomUUID(), a=crypto.randomUUID(), b=crypto.randomUUID(), team=crypto.randomUUID(), token=crypto.randomUUID();
  const slug='retry-'+crypto.randomUUID().slice(0,8), now=Date.now();
  await env.ACCOUNTS.batch([
    ...[owner,a,b].map(id=>env.ACCOUNTS.prepare('INSERT INTO accounts (id,created_at,email) VALUES (?,?,?)').bind(id,now,id+'@example.test')),
    env.ACCOUNTS.prepare('INSERT INTO teams (id,slug,name,created_by_account,created_at,updated_at) VALUES (?,?,?,?,?,?)').bind(team,slug,'Retry team',owner,now,now),
    env.ACCOUNTS.prepare('INSERT INTO team_invites (id,team_id,token_hash,role,created_by,created_at,expires_at) VALUES (?,?,?,?,?,?,?)').bind(token,team,await sha256Hex(token),'member',owner,now,now+60000),
  ]);
  return {owner,a,b,team,slug,token};
}

it('a lost invitation reply can be retried, but removed membership cannot be resurrected', async()=>{
  const f=await fixture();
  const first=await acceptTeamInvite(env,f.a,null,f.slug,f.token);
  expect(await acceptTeamInvite(env,f.a,null,f.slug,f.token)).toEqual(first);
  await env.ACCOUNTS.prepare('DELETE FROM team_members WHERE team_id=? AND account_id=?').bind(f.team,f.a).run();
  await expect(acceptTeamInvite(env,f.a,null,f.slug,f.token)).rejects.toMatchObject({status:410});
  expect(await env.ACCOUNTS.prepare('SELECT * FROM team_members WHERE team_id=?').bind(f.team).all()).toMatchObject({results:[]});
});

it('concurrent invitation acceptance admits only one recipient',async()=>{
  const f=await fixture();
  const attempts=await Promise.allSettled([f.a,f.b].map(id=>acceptTeamInvite(env,id,null,f.slug,f.token)));
  expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const members=await env.ACCOUNTS.prepare('SELECT account_id FROM team_members WHERE team_id=?').bind(f.team).all();
  expect(members.results).toHaveLength(1);
  const invite=await env.ACCOUNTS.prepare('SELECT redeemed_by FROM team_invites WHERE id=?').bind(f.token).first();
  expect(invite?.redeemed_by).toBe(members.results[0]?.account_id);
});

it('a failed membership write leaves the invitation usable',async()=>{
  const f=await fixture();
  // Foreign-key failure exercises actual transactional rollback, not a mock throw.
  await expect(acceptTeamInvite(env,crypto.randomUUID(),null,f.slug,f.token)).rejects.toThrow();
  expect(await env.ACCOUNTS.prepare('SELECT redeemed_at FROM team_invites WHERE id=?').bind(f.token).first()).toEqual({redeemed_at:null});
  expect(await acceptTeamInvite(env,f.a,null,f.slug,f.token)).toMatchObject({joined:true});
});


it('reopening an accepted invitation offers Team Home, but other accounts cannot reuse it',async()=>{
  const f=await fixture();
  await acceptTeamInvite(env,f.a,null,f.slug,f.token);
  for(const [id,expectedStatus] of [[f.a,200],[f.b,410]] as const){
    const sessionToken=crypto.randomUUID();
    await env.ACCOUNTS.prepare('INSERT INTO sessions (hash,account_id,created_at,expires_at) VALUES (?,?,?,?)').bind(await sha256Hex(sessionToken),id,Date.now(),Date.now()+60000).run();
    const response=await req(`/team/invite/${f.slug}/${f.token}`,{headers:{Cookie:`__Host-tendriller=${sessionToken}`}});
    expect(response.status).toBe(expectedStatus);
    if(expectedStatus===200) expect(await response.text()).toContain('Open Team Home');
  }
});

it('a new member invitation does not revive an expired administrator role',async()=>{
  const f=await fixture();
  await env.ACCOUNTS.prepare('INSERT INTO team_members (team_id,account_id,role,joined_at,expires_at) VALUES (?,?,?,?,?)').bind(f.team,f.a,'admin',Date.now()-10000,Date.now()-1000).run();
  expect(await acceptTeamInvite(env,f.a,null,f.slug,f.token)).toMatchObject({role:'member'});
});


it('keeps an enduring owner through role changes, expiry and concurrent departures',async()=>{
  const f=await fixture(), now=Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO team_members (team_id,account_id,role,joined_at) VALUES (?,?,?,?)').bind(f.team,f.owner,'owner',now),
    env.ACCOUNTS.prepare('INSERT INTO team_members (team_id,account_id,role,joined_at) VALUES (?,?,?,?)').bind(f.team,f.a,'admin',now),
  ]);
  await expect(upsertTeamMember(env,f.owner,f.slug,{accountId:f.owner,role:'admin'})).rejects.toMatchObject({status:409,code:'last_team_owner'});
  await expect(upsertTeamMember(env,f.owner,f.slug,{accountId:f.owner,role:'owner',expiresAt:now+60000})).rejects.toMatchObject({status:409,code:'last_team_owner'});
  await expect(removeTeamMember(env,f.owner,f.slug,f.owner)).rejects.toMatchObject({status:409,code:'last_team_owner'});
  await upsertTeamMember(env,f.owner,f.slug,{accountId:f.a,role:'owner'});
  const attempts=await Promise.allSettled([
    removeTeamMember(env,f.owner,f.slug,f.owner),removeTeamMember(env,f.a,f.slug,f.a),
  ]);
  expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const owners=await env.ACCOUNTS.prepare("SELECT account_id FROM team_members WHERE team_id=? AND role='owner' AND expires_at IS NULL").bind(f.team).all();
  expect(owners.results).toHaveLength(1);
});
