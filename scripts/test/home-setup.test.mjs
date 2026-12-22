import test from 'node:test';
import assert from 'node:assert/strict';
import {homeInitializationPayload} from '../../contract/home-setup.mjs';
import {requireHomeSetup} from '../../docs/tutorial/shared/helpers/home-setup.mjs';
import { fake } from './helpers/fake.mjs';
const personal=/** @type {const} */({format:'tendriller-home-setup/v1',kind:'personal',scope:'account',pageId:'page',applicationId:'app'});
const org={...personal,kind:/** @type {const} */('organization'),scope:'org:test'};
/** A page configuration with only what Home reads. @param {unknown} fields */
const page=fields=>/** @type {Parameters<typeof requireHomeSetup>[0]} */ (fields);
test('Home initialization names its reservation and log',()=>{
  assert.deepEqual(homeInitializationPayload(fake(org),'root'),{pageId:'page',applicationId:'app',scope:'org:test',logId:'root'});
});
test('old Home roots require explicit recreation rather than compatibility authority',()=>{
  assert.throws(()=>requireHomeSetup(page({})),{code:'HOME_NATIVE_ROOT_REQUIRED'});
  assert.throws(()=>requireHomeSetup(page({homeSetup:{...org,format:'tendriller-home-setup/v0'}})),{code:'HOME_NATIVE_ROOT_REQUIRED'});
});
test('a team Home asks for no controllers or threshold: governance is on the page log',()=>{
  const configuration={homeSetup:org,page_url:'https://home.example/'};
  assert.equal(requireHomeSetup(page(configuration)),org);
  assert.equal(Object.hasOwn(configuration,'homeAuthority'),false);
  assert.equal(requireHomeSetup(page({homeSetup:personal})),personal);
});
