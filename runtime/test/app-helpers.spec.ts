import { createServer, type Server } from "node:http";
import { build } from "../../scripts/lib/esbuild.ts";
import { test, expect } from "@playwright/test";

// The kit dashboard and feedback helpers in a real DOM (keyboard, pointer, layout). The page's chat
// is the runtime chat (window.tendril.chat), qualified in utility-layout.spec.ts.
let origin: string, server: Server;
test.beforeAll(async () => {
  const dashboard = await build({ entryPoints: [new URL('../../docs/tutorial/shared/ui/dashboard.mjs', import.meta.url).pathname], bundle: true, format: 'esm', write: false });
  server = createServer((request, response) => {
    if (request.url === '/dashboard.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(dashboard.outputFiles[0].text); return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Application helper qualification</title>
      <style>body{margin:0}main{min-width:0}</style><main id="dashboard"></main>
      <script type="module">
        import {mountDashboardShell,mountMetricCard,mountFeedListCard,mountFeedbackCard} from '/dashboard.js';
window.feedback=[];window.actions=[];window.failSend=false;window.chatCalls=[];window.chatOpened=0;
        if(!new URL(location.href).searchParams.has('noChat'))window.tendril={chat:{configure(o){window.chatCalls.push(o);return()=>{}},open(){window.chatOpened++}}};
        window.dashboard=mountDashboardShell(document.querySelector('main'),{title:'Operations'});
        window.metric=mountMetricCard(window.dashboard.grid,{title:'Temperature',unit:'°C'});
        window.activity=mountFeedListCard(window.dashboard.grid,{title:'Alerts'});
        window.custom=mountMetricCard(window.dashboard.grid,{title:'Disk',ask:context=>{window.customAsk=context}});
        const autoFeedback=new URL(location.href).searchParams.has('autoFeedback');
        window.feedbackCard=mountFeedbackCard(window.dashboard.grid,{
          ...(autoFeedback?{allowNote:false,choices:[{label:'Proceed',value:0},{label:'Pause',value:false}]}:{}),
          onSubmit:input=>{window.feedback.push(input);if(autoFeedback)return new Promise((resolve,reject)=>{
            window.finishFeedback=resolve;window.failFeedback=()=>reject(Error('Feedback unavailable'));
          })}
        });
        window.ready=true;
      </script></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No fixture server address');
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  if (!server) return;
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections(); await closed;
});
interface DashboardMetricCard {
  update: (value: { value: number; history: number[]; delta?: string; detail?: string }) => void;
  setError: (message: string) => void;
  close: () => void;
}
interface DashboardFeedCard {
  update: (items: Array<{ title: string; detail: string; badge: string; tone: string }>) => void;
  close: () => void;
}
interface DashboardCloseable {
  close: () => void;
}
interface AppHelperChatCall {
  context: { label: string; data: unknown };
}
interface AppHelperWindow extends Window {
  ready?: boolean;
  feedback?: Array<{ choice: string | number | boolean; note: string }>;
  finishFeedback?: () => void;
  failFeedback?: () => void;
  metric?: DashboardMetricCard;
  custom?: DashboardCloseable;
  activity?: DashboardFeedCard;
  feedbackCard?: DashboardCloseable;
  dashboard?: DashboardCloseable;
  chatCalls?: AppHelperChatCall[];
  chatOpened?: number;
  customAsk?: { label: string };
}

test.beforeEach(async ({ page }) => {
  await page.goto(origin); await page.waitForFunction(() => (window as AppHelperWindow).ready);
});

test('feedback serializes async submissions, preserves failures and accepts falsy choice values', async ({ page }) => {
  await page.goto(`${origin}/?autoFeedback`); await page.waitForFunction(() => (window as AppHelperWindow).ready);
  const proceed = page.getByRole('button', { name: 'Proceed', exact: true });
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await proceed.click();
  await expect(proceed).toBeDisabled(); await expect(pause).toBeDisabled();
  await pause.dispatchEvent('click');
  expect(await page.evaluate(() => (window as AppHelperWindow).feedback)).toEqual([{choice:0,note:''}]);
  await page.evaluate(() => (window as AppHelperWindow).failFeedback?.());
  await expect(page.getByRole('status')).toHaveText('Feedback unavailable');
  await expect(proceed).toHaveAttribute('aria-pressed', 'true');
  await expect(proceed).toBeEnabled();
  await proceed.click(); await page.evaluate(() => (window as AppHelperWindow).finishFeedback?.());
  await expect(page.getByRole('status')).toHaveText('Feedback sent.');
  await pause.click(); await page.evaluate(() => (window as AppHelperWindow).finishFeedback?.());
  await expect(page.getByRole('status')).toHaveText('Feedback sent.');
  expect(await page.evaluate(() => (window as AppHelperWindow).feedback)).toEqual([{choice:0,note:''},{choice:0,note:''},{choice:false,note:''}]);
});

test('dashboard empty/live/error views, feedback and disposal', async ({ page }, testInfo) => {
  await expect(page.getByText('No items yet.', { exact: true })).toBeVisible();
  await expect(page.locator('.td-metric-value').first()).toHaveText('—');
  await page.screenshot({path:testInfo.outputPath('empty.png'),fullPage:true});
  await page.evaluate(() => {
    const w = window as AppHelperWindow;
    w.metric?.update({value:23,history:[18,20,23],detail:'Room sensor'});
    w.activity?.update([{title:'Window open',detail:'Check the north room',badge:'Warning',tone:'warn'}]);
  });
  await expect(page.locator('.td-metric-value').first()).toHaveText('23');
  await expect(page.getByText('Window open', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Investigate', exact: true }).click();
  await page.locator('.td-note').fill('Please check');
  await page.getByRole('button', { name: 'Send feedback', exact: true }).click();
  await expect(page.getByText('Feedback sent.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as AppHelperWindow).feedback)).toEqual([{choice:'Investigate',note:'Please check'}]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('live.png'),fullPage:true});
  await page.evaluate(() => (window as AppHelperWindow).metric?.setError('Sensor unavailable'));
  await expect(page.getByText('Sensor unavailable', {exact:true})).toBeVisible();
  await page.evaluate(() => { const w = window as AppHelperWindow; w.metric?.close(); w.custom?.close(); w.activity?.close(); w.feedbackCard?.close(); w.dashboard?.close(); });
  await expect(page.locator('.td-shell')).toHaveCount(0);
});

test('Ask hands a card or a feed item to the page chat as its context', async ({ page }) => {
  await page.evaluate(() => {
    const w = window as AppHelperWindow;
    w.metric?.update({value:23,history:[18,20,23],delta:'+3',detail:'Room sensor'});
    w.activity?.update([{title:'Window open',detail:'Check the north room',badge:'Warning',tone:'warn'}]);
  });
  await page.getByRole('button', { name: 'Ask about Temperature' }).click();
  const [metricAsk] = await page.evaluate(() => (window as AppHelperWindow).chatCalls ?? []);
  expect(metricAsk.context.label).toBe('Temperature');
  expect(metricAsk.context.data).toMatchObject({ value: 23, unit: '°C', delta: '+3', detail: 'Room sensor', history: [18, 20, 23] });
  expect(await page.evaluate(() => (window as AppHelperWindow).chatOpened)).toBe(1);
  await page.getByRole('button', { name: 'Ask about Window open' }).click();
  const itemAsk = (await page.evaluate(() => (window as AppHelperWindow).chatCalls ?? []))[1];
  expect(itemAsk.context).toEqual({ label: 'Alerts: Window open', data: { title: 'Window open', detail: 'Check the north room', badge: 'Warning', tone: 'warn' } });
  // A custom hand-off replaces the page chat.
  await page.getByRole('button', { name: 'Ask about Disk' }).click();
  expect(await page.evaluate(() => (window as AppHelperWindow).customAsk?.label)).toBe('Disk');
  expect(await page.evaluate(() => (window as AppHelperWindow).chatCalls?.length)).toBe(2);
  await page.getByRole('button', { name: 'Ask about Temperature' }).focus();
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => (window as AppHelperWindow).chatCalls?.length)).toBe(3);
});

test('without a page chat the Ask buttons stay hidden, except a custom hand-off', async ({ page }) => {
  await page.goto(`${origin}/?noChat`); await page.waitForFunction(() => (window as AppHelperWindow).ready);
  await expect(page.getByRole('button', { name: 'Ask about Temperature' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Ask about Disk' })).toBeVisible();
});
