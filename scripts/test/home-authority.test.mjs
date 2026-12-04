import test from 'node:test';
import assert from 'node:assert/strict';
import {homeAuthorityProposal} from '../../docs/tutorial/shared/helpers/home-authority.mjs';
const source='a'.repeat(64),generation='b'.repeat(64);
test('Home proposals bind the exact source, canonical command and optional digest',()=>{
  const value={source,command:{action:'revoke',epoch:'root',generation}};
  const parsed=homeAuthorityProposal(source,JSON.stringify(value));
  assert.match(parsed.generation,/^[0-9a-f]{64}$/u);
  assert.deepEqual(homeAuthorityProposal(source,parsed),parsed);
  assert.throws(()=>homeAuthorityProposal('c'.repeat(64),value),{code:'HOME_AUTHORITY_SOURCE_MISMATCH'});
  assert.throws(()=>homeAuthorityProposal(source,{...parsed,generation:'d'.repeat(64)}),{code:'HOME_AUTHORITY_COMMAND_MISMATCH'});
  assert.throws(()=>homeAuthorityProposal(source,{...value,unreviewed:true}),{code:'HOME_AUTHORITY_FORMAT_INVALID'});
  assert.throws(()=>homeAuthorityProposal(source,{source,command:{...value.command,unreviewed:true}}),/AUTHORITY_INVALID/);
});
test('controller rotation must explicitly name full distinct sorted keys and carried generations',()=>{
  const command={action:'rotate',epoch:'root',nonce:'11'.repeat(16),policy:{controllers:['11'.repeat(1952),'22'.repeat(1952)],threshold:2},carry:[generation]};
  assert.equal(homeAuthorityProposal(source,{source,command}).command.policy.threshold,2);
  assert.throws(()=>homeAuthorityProposal(source,{source,command:{...command,policy:{...command.policy,threshold:3}}}),/AUTHORITY_INVALID/);
  assert.throws(()=>homeAuthorityProposal(source,{source,command:{...command,policy:{...command.policy,controllers:[command.policy.controllers[0],command.policy.controllers[0]]}}}),/AUTHORITY_INVALID/);
});
