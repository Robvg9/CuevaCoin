import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

// Run from the parent of two clean checkouts, without a signed-in session.
const mime = { js:'text/javascript', mjs:'text/javascript', html:'text/html', css:'text/css',
  json:'application/json', png:'image/png', svg:'image/svg+xml', ico:'image/x-icon' };
const browser = await chromium.launch({channel:'chrome'});
const samples = [];
async function measure(root, round) {
  const server = createServer(async (req,res) => {
    const path = new URL(req.url,'http://localhost').pathname;
    const file = path === '/' ? '/index.html' : path;
    const type = mime[file.split('.').at(-1)];
    if (!type || !/^\/(?:js\/[\w./-]+|[\w-]+\.[\w]+)$/.test(file) || file.includes('..')) {
      res.writeHead(404).end(); return;
    }
    try {
      const bytes = await readFile(root+file);
      res.writeHead(200,{'Content-Type':type}).end(bytes);
    } catch {res.writeHead(404).end();}
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const context = await browser.newContext({viewport:{width:390,height:844}});
  try {
    const page = await context.newPage();
    const url = 'http://127.0.0.1:'+server.address().port+'/';
    await page.addInitScript(() => {
      window.metrics = {lcp:null,cls:0};
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) window.metrics.lcp = e.startTime;
      }).observe({type:'largest-contentful-paint',buffered:true});
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) if (!e.hadRecentInput) window.metrics.cls += e.value;
      }).observe({type:'layout-shift',buffered:true});
    });
    page.setDefaultTimeout(25000);
    for (const mode of ['cold','warm','offline']) {
      if (mode === 'offline') await context.setOffline(true);
      const response = await page.goto(url,{waitUntil:'domcontentloaded'});
      assert.equal(response.status(),200);
      if (mode==='offline') {
        assert.ok(response.fromServiceWorker(),'offline document must come from the Service Worker');
        assert.equal(await page.locator('#login-form').count(),1);
        break;
      }
      await page.locator('#login-form').waitFor({state:'visible'});
      const ready = await page.evaluate(()=>performance.now());
      await page.waitForFunction(async()=>!!(await navigator.serviceWorker.getRegistration())?.active);
      await page.waitForLoadState('load');
      await page.waitForTimeout(800);
      const metrics = await page.evaluate(()=>({...window.metrics,resources:performance.getEntriesByType('resource').length}));
      assert.ok(metrics.lcp > 0,'expected a paint measurement');
      samples.push({root,round,mode,ready,...metrics});
      console.log(JSON.stringify(samples.at(-1)));
    }
  } finally {
    await context.close();
    server.closeAllConnections();
    server.close();
  }
}
try {
  for(let i=0;i<3;i++) {
    for(const root of i%2 ? ['candidate','baseline'] : ['baseline','candidate']) await measure(root,i);
  }
  for(const root of ['baseline','candidate']) for(const mode of ['cold','warm']) {
    const rows = samples.filter(row=>row.mode===mode && row.root===root);
    const median = key => rows.map(row=>row[key]).sort((a,b)=>a-b)[1];
    console.log('MEDIAN',root,mode,JSON.stringify({ready:median('ready'),lcp:median('lcp'),cls:median('cls'),resources:median('resources')}));
  }
} finally {await browser.close();}
