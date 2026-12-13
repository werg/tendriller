import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

test('desktop canvases leave the preview controls and history accessible', async () => {
  const html = await readFile(new URL('../../../docs/tutorial/templates/desktop/index.html',import.meta.url),'utf8');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html.match(/<style>[\s\S]*?<\/style>/)[0]+`
      <div id="body" style="display:flex;flex-direction:column">
        <div style="flex:1;min-height:0;display:flex;flex-direction:column">
          <div class="canvas-app">
            <div class="canvas-toolbar"><button>Step</button></div>
            <canvas class="canvas-surface" width="640" height="360"></canvas>
          </div>
        </div>
        <div class="live-previews"><button>Join live preview</button></div>
        <div class="scrubber-bar"><input type="range"></div>
      </div>`);
    for (const [width,height] of [[974,610],[390,340]]) {
      const boxes = await page.evaluate(([width,height])=>{
        const body = document.getElementById('body');
        Object.assign(body.style,{width:width+'px',height:height+'px'});
        return ['canvas','.live-previews','.scrubber-bar'].map(s=>body.querySelector(s).getBoundingClientRect().toJSON());
      },[width,height]);
      const [canvas,preview,history] = boxes;
      assert.ok(canvas.bottom <= preview.top+1 && canvas.height>0,JSON.stringify(boxes));
      assert.ok(canvas.width<=width && preview.bottom<=history.top+1);
    }
  } finally { await browser.close(); }
});
