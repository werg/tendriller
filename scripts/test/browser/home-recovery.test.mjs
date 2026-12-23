import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { build } from '../../lib/esbuild.mjs';
import { chromium } from '@playwright/test';

test('Home recovery makes account storage explicit and keeps a saved code usable on desktop and phone', async t => {
  const bundle = await build({stdin:{contents:"export * from './helpers/home-recovery.mjs'; export { adoptDesign } from './ui/design.mjs';",
    resolveDir:new URL('../../../docs/tutorial/shared',import.meta.url).pathname},
    bundle:true,platform:'browser',format:'esm',write:false});
  const server = createServer((req,res) => {
    const script = req.url === '/recovery.mjs';
    res.setHeader('content-type',script ? 'text/javascript' : 'text/html');
    res.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta name="viewport" content="width=device-width"><title>Home</title>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve=>server.close(resolve)));
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  for (const width of [1280,390]) {
    const page = await browser.newPage({viewport:{width,height:844}});
    try {
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.evaluate(async () => {
        const {adoptDesign,openHomeRecoveryDialog} = await import(('/recovery.mjs'));
        adoptDesign(); // as on a real page: where a toast lies decides what can be clicked
        window.actions = [];
        let saved,hosted = false;
        window.openRecovery = (mode,enabled) => {
          void openHomeRecoveryDialog({mode,enabled,configuration:{passkey:'off'},session:{extensions:{
            async call(name,args) {
              if (name === 'groups.ensureDeclared') return;
              if (name === 'homeRecovery.methods') return {accountStorage:true,passkeyStorage:false,hosted,passkey:false};
              if (name === 'homeRecovery.enable') { saved=args[0];hosted=args[1].hosted; }
              if (name === 'homeRecovery.open' && args[0] !== saved) throw Error('Enter your saved Home code.');
              window.actions.push(name);
            }
          }}});
        };
        window.openRecovery('settings',false);
      });
      const account = page.getByRole('button',{name:'Automatic'});
      await account.waitFor();
      assert.deepEqual(await page.evaluate(()=>window.actions),[]);
      assert.equal(await page.getByLabel('Home recovery code').count(),0);
      await page.getByRole('button',{name:'Only I hold the key'}).click();
      assert.equal(await page.getByLabel('Home recovery code').count(),0);
      await page.getByRole('button',{name:'Use a recovery code'}).click();
      const code = await page.getByLabel('Home recovery code').inputValue();
      await page.getByRole('button',{name:'I saved my code'}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      await page.evaluate(()=>window.openRecovery('open',true));
      await page.getByRole('dialog').getByLabel('Home recovery code').fill(code);
      await page.getByRole('button',{name:'Use my saved code'}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      await page.evaluate(()=>window.openRecovery('settings',false));
      await account.click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      await page.evaluate(()=>window.openRecovery('open',true));
      await page.getByRole('button',{name:'Recover with my account'}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      await page.evaluate(()=>window.openRecovery('open',true));
      await page.getByRole('dialog').getByText('Recovery code',{exact:true}).click();
      const input = page.getByRole('dialog').getByLabel('Home recovery code',{exact:true});
      await input.fill('bad-code');
      await page.getByRole('button',{name:'Use my saved code'}).click();
      await page.getByRole('status').filter({hasText:'Enter your saved Home code.'}).waitFor();
      await page.getByRole('button',{name:'Close',exact:true}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
      await page.evaluate(()=>window.openRecovery('inbox',true));
      await page.waitForFunction(()=>window.actions.length === 5);
      assert.equal(await page.getByRole('dialog').count(),0);
      assert.deepEqual(await page.evaluate(()=>window.actions),['homeRecovery.enable','homeRecovery.open','homeRecovery.enable','homeRecovery.openHosted','homeRecovery.openHosted']);

      // Inline first-run mode renders inside one card (zero modal dialog overlay) and auto-completes hosted setup in 1 click.
      const inlineAuto = await page.evaluate(async () => {
        const {openHomeRecoveryDialog} = await import(('/recovery.mjs'));
        const container = document.createElement('main');
        document.body.append(container);
        const calls = [];
        const completed = [];
        const ok = await openHomeRecoveryDialog({
          mode:'setup', container, initialMethod:'hosted', destination:'Daily Anchor',
          enabled:false, configuration:{passkey:'off'},
          methods:{accountStorage:true, passkeyStorage:false, hosted:false, passkey:false, enrollment:null},
          session:{extensions:{
            async call(name, args) { calls.push([name, Boolean(args[1]?.hosted)]); },
          }},
          onComplete:async m => { completed.push(m); },
        });
        const dialogCount = document.querySelectorAll('dialog').length;
        container.remove();
        return {ok, calls, completed, dialogCount};
      });
      assert.deepEqual(inlineAuto, {ok:true, calls:[['homeRecovery.enable', true]], completed:['hosted'], dialogCount:0});

      // Inline private mode skips the redundant 3-option chooser and lands directly on the private key step.
      await page.evaluate(() => {
        const container = document.createElement('main');
        container.id = 'inline-private';
        document.body.append(container);
        void import(('/recovery.mjs')).then(({openHomeRecoveryDialog}) => openHomeRecoveryDialog({
          mode:'setup', container, initialMethod:'private', destination:'Daily Anchor',
          enabled:false, configuration:{passkey:'off'},
          methods:{accountStorage:true, passkeyStorage:false, hosted:false, passkey:false, enrollment:null},
          session:{extensions:{ async call() {} }},
        }));
      });
      await page.locator('#inline-private').getByRole('button', {name:'Use a recovery code', exact:true}).waitFor();
      assert.equal(await page.locator('dialog').count(), 0);
      await page.locator('#inline-private').getByRole('button', {name:'Close'}).click();
      await page.evaluate(() => document.getElementById('inline-private')?.remove());
    } finally { await page.close(); }
  }
});
