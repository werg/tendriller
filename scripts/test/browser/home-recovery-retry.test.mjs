import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { build } from '../../lib/esbuild.mjs';
import { chromium } from '@playwright/test';

test('Home setup retries retain the recovery code and do not replace a saved method while completing setup', async t => {
  const bundle = await build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/home-recovery.mjs',import.meta.url).pathname],
    bundle:true,platform:'browser',format:'esm',write:false});
  const server = createServer((req,res) => {
    const script = req.url === '/recovery.mjs';
    res.setHeader('content-type',script ? 'text/javascript' : 'text/html');
    res.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta name="viewport" content="width=device-width"><title>Home setup</title>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve=>server.close(resolve)));
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844}});
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async () => {
    const {openHomeRecoveryDialog} = await import(/** @type {any} */ ('/recovery.mjs'));
    window.enabledSeeds = [];
    window.completedMethods = [];
    window.setupResult = null;
    void openHomeRecoveryDialog({mode:'setup',enabled:false,configuration:{passkey:'off'},session:{extensions:{
      async call(name,args) {
        if (name === 'homeRecovery.methods') return {accountStorage:false,passkeyStorage:false};
        if (name === 'groups.ensureDeclared') return;
        if (name === 'homeRecovery.enable') {
          window.enabledSeeds.push(args[0]);
          if (window.enabledSeeds.length === 1) throw Error('Your connection dropped. Try again.');
        }
      },
    }},onComplete:async method => {
      window.completedMethods.push(method);
      if (window.completedMethods.length === 1) throw Error('Your recovery method is still syncing. Try again.');
    }}).then(result => { window.setupResult = result; });
  });
  await page.getByRole('button',{name:'Use a recovery code',exact:true}).click();
  const code = await page.getByLabel('Home recovery code').inputValue();
  await page.getByRole('button',{name:'I saved my code',exact:true}).click();
  await page.getByRole('status').filter({hasText:'Your connection dropped.'}).waitFor();
  assert.equal(await page.getByLabel('Home recovery code').inputValue(),code);
  await page.getByRole('button',{name:'I saved my code',exact:true}).click();
  await page.getByRole('status').filter({hasText:'Your recovery method is still syncing.'}).waitFor();
  await page.getByRole('button',{name:'Try again',exact:true}).click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.waitForFunction(()=>window.setupResult === true);
  const result = await page.evaluate(()=>({seeds:window.enabledSeeds,methods:window.completedMethods}));
  assert.deepEqual(result.seeds,[code.replaceAll('-',''),code.replaceAll('-','')]);
  assert.deepEqual(result.methods,['code','code']);
});
