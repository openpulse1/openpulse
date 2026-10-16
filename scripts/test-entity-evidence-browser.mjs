/** Render actual components with local fixture responses; no application credentials or external requests. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwrightPath, esbuildPath, outputDirectory, appointmentFile] = process.argv.slice(2);
if (!playwrightPath || !esbuildPath || !outputDirectory) throw new Error('Usage: node scripts/test-entity-evidence-browser.mjs PLAYWRIGHT_ENTRY ESBUILD_ENTRY OUTPUT_DIR');
const { chromium } = await import(pathToFileURL(resolve(playwrightPath)).href);
const { build } = await import(pathToFileURL(resolve(esbuildPath)).href);
const root = process.cwd();
const temp = await mkdtemp(join(tmpdir(), 'entity-evidence-browser-'));
await writeFile(join(temp, 'navigation.jsx'), `import {useSyncExternalStore} from 'react';
const listen=fn=>{window.addEventListener('popstate',fn);return()=>window.removeEventListener('popstate',fn)};
export function useSearchParams(){return new URLSearchParams(useSyncExternalStore(listen,()=>location.search))}
export function useRouter(){return {push(url){history.pushState({},'',url);dispatchEvent(new PopStateEvent('popstate'))}}}
`);
await writeFile(join(temp, 'link.jsx'), `import React from 'react'; export default function Link(props){return React.createElement('a',props)}`);
await writeFile(join(temp, 'entry.jsx'), `import React from 'react';import {createRoot} from 'react-dom/client';
import Panel from ${JSON.stringify(join(root, 'app/dashboard/entities/entity-evidence-panel.tsx'))};
import Page from ${JSON.stringify(join(root, 'app/dashboard/entities/page.tsx'))};
const root=createRoot(document.getElementById('root'));
window.mountPanel=props=>root.render(React.createElement(Panel,props));
window.mountPage=()=>root.render(React.createElement(Page));
`);
await build({ entryPoints: [join(temp, 'entry.jsx')], outfile: join(temp, 'bundle.js'), bundle: true,
  platform: 'browser', jsx: 'automatic', nodePaths: [join(root, 'node_modules')],
  alias: { 'next/navigation': join(temp, 'navigation.jsx'), 'next/link': join(temp, 'link.jsx'), '@': root },
  define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent' });
const cssDirectory = join(root, '.next/static/css');
const css = (await Promise.all((await readdir(cssDirectory)).filter(name => name.endsWith('.css')).map(name => readFile(join(cssDirectory, name), 'utf8')))).join('\n');
const bundle = await readFile(join(temp, 'bundle.js'));
const server = createServer((req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('content-type', 'text/javascript'); res.end(bundle); }
  else if (req.url === '/style.css') { res.setHeader('content-type', 'text/css'); res.end(css); }
  else { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body style="padding:24px;background:var(--op-bg);color:var(--op-text-primary)"><div id="root"></div><script src="/bundle.js"></script></body></html>'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
let checks = 0;
const check = label => { checks++; console.log('PASS ' + label); };
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    if (route.request().url().startsWith(origin)) await route.continue(); else await route.abort();
  });
  await page.goto(origin);
  await page.evaluate(() => {
    const original = window.fetch;
    window.abortedRequests = [];
    window.fetch = (url, options) => {
      options?.signal?.addEventListener('abort', () => window.abortedRequests.push(String(url)), { once: true });
      return original(url, options);
    };
  });
  const raw = { connectionId: 'a'.repeat(64), identityKey: 'b'.repeat(64), sourceId: 'source-A', name: 'Zoë Dlamini',
    contextText: '🔥 Exact source passage.\n<script>window.injected=true</script>', mentionSpan: { start: 2, end: 13, text: 'Zoë Dlamini' },
    sourceUrl: 'https://source.test/doc', sourceClass: 'document', publishedAt: '2026-10-12T12:00:00Z', pageStart: 7, pageEnd: 8 };
  const initial = { ...raw, passage: raw.contextText, span: raw.mentionSpan };
  const mount = async (evidence, entityId = 'entity-A') => {
    await page.evaluate(props => window.mountPanel(props), { entityId, initialEvidence: evidence });
    await page.getByRole('region', { name: 'Attributable evidence' }).waitFor();
  };
  await mount(null); await page.getByText('Source evidence is currently unavailable.').waitFor(); check('unavailable state renders');
  await mount({ citations: [], nextCursor: null }); await page.getByText('No attributable passages found in the available evidence.').waitFor(); check('empty state differs from unavailable');
  if (appointmentFile) {
    const appointments = JSON.parse(await readFile(appointmentFile, 'utf8'));
    await mount({ citations: [], nextCursor: null, appointments }, 'appointments');
    await page.getByRole('link', { name: 'View official source' }).waitFor();
    assert.equal(await page.locator('blockquote').textContent(), appointments[0].sourceText);
    assert.equal(await page.locator('time').getAttribute('datetime'), appointments[0].effectiveDate);
    for (const period of appointments[0].tenurePeriods ?? []) {
      await page.getByText(`Earlier period reported by this source: ${period.startDate} to ${period.endDate}.`, { exact: true }).waitFor();
    }
    assert.equal(await page.getByText('No attributable passages found in the available evidence.').count(), 0);
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({ path: join(outputDirectory, `appointment-${width}.png`), fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    check('real official appointment renders exact passage, dated event and source without empty state or overflow');
  }
  const requests = []; let response = { citations: [], nextCursor: 'second' }; let fail = false;
  await page.route('**/api/entities/evidence?**', async route => {
    requests.push(new URL(route.request().url()));
    await route.fulfill({ status: fail ? 503 : 200, contentType: 'application/json', body: JSON.stringify(response) });
  });
  await mount({ citations: [], nextCursor: 'first|+&' });
  await page.getByRole('button', { name: 'Load more evidence' }).focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('button')?.textContent === 'Load more evidence');
  assert.equal(requests.length, 1); assert.equal(requests[0].searchParams.get('cursor'), 'first|+&'); check('keyboard pagination preserves empty-page continuation and cursor');
  response = { citations: [raw, raw], nextCursor: 'third' };
  await page.getByRole('button', { name: 'Load more evidence' }).click(); await page.locator('blockquote').waitFor();
  assert.equal(await page.locator('blockquote').count(), 1); assert.equal(await page.locator('blockquote').textContent(), raw.contextText);
  assert.equal(await page.evaluate(() => window.injected), undefined); assert.equal(await page.getByRole('link', { name: 'View source' }).getAttribute('href'), raw.sourceUrl);
  await page.getByText('pp. 7–8', { exact: true }).waitFor(); check('real API shape renders exact safe passage, links and pages; within-page duplicates removed');
  fail = true; await page.getByRole('button', { name: 'Load more evidence' }).click(); await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('blockquote').count(), 1); check('failure preserves existing evidence and offers retry');
  fail = false; response = { citations: [raw, { ...raw, connectionId: 'c'.repeat(64), contextText: 'Second passage' }], nextCursor: null };
  await page.getByRole('button', { name: 'Retry' }).click(); await page.getByText('Second passage', { exact: true }).waitFor();
  assert.equal(await page.locator('blockquote').count(), 2); assert.equal(await page.getByRole('button').count(), 0); check('retry appends unique records across pages and ends pagination');
  await mount({ citations: [initial], nextCursor: 'stall' }, 'stall'); response = { citations: [], nextCursor: 'stall' };
  await page.getByRole('button', { name: 'Load more evidence' }).click(); await page.getByRole('alert').waitFor(); check('repeated cursor fails without an automatic request loop');
  await mount({ citations: [{ ...initial, sourceUrl: 'javascript:alert(1)' }], nextCursor: null }, 'unsafe');
  await page.getByText('javascript:alert(1)', { exact: true }).waitFor(); assert.equal(await page.getByRole('link').count(), 0); check('unsafe URL remains plain text');
  await page.unroute('**/api/entities/evidence?**');
  let release; const delayed = new Promise(resolve => { release = resolve; }); let started = false;
  await page.route('**/api/entities/evidence?**', async route => { started = true; await delayed; await route.fulfill({ json: { citations: [raw], nextCursor: null } }).catch(() => {}); });
  await mount({ citations: [], nextCursor: 'pending' }, 'old'); await page.getByRole('button', { name: 'Load more evidence' }).click();
  assert.equal(started, true); await mount({ citations: [{ ...initial, passage: 'New entity passage' }], nextCursor: null }, 'new');
  await page.getByText('New entity passage', { exact: true }).waitFor(); release();
  await page.waitForTimeout(50); assert.equal(await page.locator('blockquote').textContent(), 'New entity passage');
  assert.equal(await page.evaluate(() => window.abortedRequests.some(url => url.includes('id=old'))), true); check('switching entities discards late pagination responses');
  await page.unroute('**/api/entities/evidence?**');
  const detail = id => ({ entity: { id, name: id==='location'?'Example Municipality':'Person ' + id, type: id==='location'?'context':'person' }, sentiment_history: [], narratives: [], top_articles: [], current_score: 0,
    trend: 'stable', evidence: { citations: [{ ...initial, passage: 'Evidence for ' + id }], nextCursor: null } });
  let finishOld; const oldDetail = new Promise(resolve => { finishOld = resolve; }); let oldStarted = false;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/dashboard/entity/A') { oldStarted = true; await oldDetail; await route.fulfill({ json: detail('A') }).catch(() => {}); return; }
    if (url.pathname.startsWith('/api/dashboard/entity/')) { await route.fulfill({ json: detail(url.pathname.split('/').at(-1)) }); return; }
    if (url.pathname.endsWith('/watchlist')) { await route.fulfill({ json: { watchlist: [
      {entity_id:'institution',entity_name:'NPA',entity_type:'institution',current_score:null,trend:'stable',last_updated:null},
      {entity_id:'location',entity_name:'Example Municipality',entity_type:'context',current_score:null,trend:'stable',last_updated:null},
    ], entity_limit: 20 } }); return; }
    await route.fulfill({ json: {} });
  });
  await page.evaluate(() => { history.pushState({}, '', '/dashboard/entities?id=A'); window.mountPage(); });
  await page.waitForTimeout(100); assert.equal(oldStarted, true);
  await page.evaluate(() => { history.pushState({}, '', '/dashboard/entities?id=B'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByRole('heading', { name: 'Person B' }).waitFor(); finishOld(); await page.waitForTimeout(50);
  assert.equal(await page.locator('blockquote').textContent(), 'Evidence for B');
  assert.equal(await page.evaluate(() => window.abortedRequests.some(url => url.includes('/entity/A'))), true); check('actual parent page ignores obsolete detail response');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.classList.toggle('dark', theme === 'dark');
    }, theme);
    await page.waitForFunction(() => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = 'var(--op-bg)';
      document.body.append(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(document.body).backgroundColor === expected;
    });
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({ path: join(outputDirectory, `${theme}-${width}.png`), fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
  }
  check('actual page renders at desktop/mobile widths in both themes without horizontal overflow');
  await page.evaluate(() => { history.pushState({}, '', '/dashboard/entities?id=location'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByRole('heading',{name:'Example Municipality'}).waitFor();await page.getByText('location',{exact:true}).waitFor();
  check('geographic entity detail uses a location label');
  await page.evaluate(() => { history.pushState({}, '', '/dashboard/entities'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByText('INSTITUTIONS',{exact:true}).waitFor();await page.getByText('LOCATIONS',{exact:true}).waitFor();
  check('new canonical categories remain available in the watchlist groups');
  await page.getByRole('button', { name: 'Add entity', exact: true }).click();
  await page.getByPlaceholder('Search entities to add…').fill('Zoë');
  await page.waitForTimeout(400); assert.equal(await page.getByPlaceholder('Search entities to add…').count(), 1); check('existing entity search remains accessible');
  assert.deepEqual(errors, []); console.log(`${checks} browser checks passed; screenshots: ${outputDirectory}`);
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
