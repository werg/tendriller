import test from 'node:test';
import assert from 'node:assert/strict';
import {homeInitializationPayload} from '../../contract/home-setup.mjs';
import {requireHomeSetup} from '../../docs/tutorial/shared/helpers/home-setup.mjs';
const personal={format:'tendriller-home-setup/v1',kind:'personal',scope:'account',pageId:'page',applicationId:'app'};
/** @type {any} */
const org={...personal,kind:'organization',scope:'org:test'};
test('Home initialization names its reservation and log',()=>{
  assert.deepEqual(homeInitializationPayload(org,'root'),{pageId:'page',applicationId:'app',scope:'org:test',logId:'root'});
});
test('old Home roots require explicit recreation rather than compatibility authority',()=>{
  assert.throws(()=>requireHomeSetup({}),{code:'HOME_NATIVE_ROOT_REQUIRED'});
  assert.throws(()=>requireHomeSetup({homeSetup:{...org,format:'tendriller-home-setup/v0'}}),{code:'HOME_NATIVE_ROOT_REQUIRED'});
});
test('a team Home asks for no controllers or threshold: governance is on the page log',()=>{
  const configuration={homeSetup:org,page_url:'https://home.example/'};
  assert.equal(requireHomeSetup(configuration),org);
  assert.equal(Object.hasOwn(configuration,'homeAuthority'),false);
  assert.equal(requireHomeSetup({homeSetup:personal}),personal);
});
