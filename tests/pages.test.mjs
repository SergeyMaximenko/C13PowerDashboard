import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { buildPages } from '../tools/build-pages.mjs';
import { publicStatus } from '../lib/public-status.mjs';

test('public export excludes credentials, identifiers and upstream errors', () => {
  const data = publicStatus({ station: { id: 'private-id', name: 'Чавдар 13' },
    password: 'secret', accessToken: 'token', historyError: 'private response',
    collectedAt: Date.now(), stale: false, output: 'on', grid: 'off',
    events: { appeared: { from: 100, to: 200, at: 150, secret: 'hidden' } } });
  const json = JSON.stringify(data);
  for (const value of ['private-id', 'secret', 'token', 'private response', 'hidden']) assert.ok(!json.includes(value));
  assert.equal(data.output, 'on');
  assert.equal(data.events.appeared.at, 150);
});

test('Pages artifact has relative assets, versioned script and styles, and no secrets', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'c13-pages-'));
  try {
    await buildPages(directory);
    const html = await readFile(path.join(directory, 'index.html'), 'utf8');
    const scriptHash = createHash('sha256').update(await readFile(new URL('../public/app.js', import.meta.url))).digest('hex').slice(0, 16);
    assert.ok(html.includes('src="./app.js?v=' + scriptHash + '"'));
    const styleHash = createHash('sha256').update(await readFile(new URL('../public/styles.css', import.meta.url))).digest('hex').slice(0, 16);
    assert.ok(html.includes('href="./styles.css?v=' + styleHash + '"'));
    assert.deepEqual((await readdir(directory)).sort(), ['.nojekyll', 'app.js', 'apple-touch-icon.png', 'favicon.svg', 'manifest.webmanifest', 'version.txt', 'sw.js', 'icon-192.png', 'icon-512.png', 'icon-maskable.png', 'index.html', 'styles.css', 'iphone-step-1.png', 'iphone-step-2.png', 'iphone-step-3.png', 'android-step-1.png', 'android-step-2.png', 'android-step-3.png',
      'generator.js', 'generator-lib.js'].sort());
    assert.ok(html.includes('<link rel="manifest" href="./manifest.webmanifest">'));
    const build = await readFile(path.join(directory, 'version.txt'), 'utf8');
    assert.match(build, /^[a-f0-9]{16}$/);
    assert.ok(html.includes('<meta name="c13-build" content="' + build + '">'));
    const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.webmanifest'), 'utf8'));
    assert.equal(manifest.display, 'standalone');
    for (const key of ['id', 'scope', 'start_url']) assert.equal(manifest[key], './');
    assert.deepEqual(manifest.icons.map(icon => [icon.sizes, icon.purpose ?? 'any']),
      [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']]);
    for (const icon of manifest.icons) {
      const png = await readFile(path.join(directory, icon.src));
      assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), icon.sizes);
    }
    // The tabs script ("Паливо та ТО", "Генератор"): versioned, and the import of the helper module is versioned too.
    const script = await readFile(path.join(directory, 'generator.js'), 'utf8');
    const hash = file => readFile(new URL('../public/' + file, import.meta.url)).then(bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16));
    assert.ok(html.includes('src="./generator.js?v=' + createHash('sha256').update(script).digest('hex').slice(0, 16) + '"'));
    assert.ok(script.includes("from './generator-lib.js?v=" + await hash('generator-lib.js') + "'"));
    // The password field is empty; no secret value or secret name may be in the page.
    assert.ok(!/type="password"[^>]*value=/i.test(html));
    assert.match(html, /name="dashboard-api" content="https:\/\/[^"]+"/);
    assert.ok(!/secret|token|REPORT_PASSWORD/i.test(html));
  } finally {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(resolved).startsWith('c13-pages-'));
    await rm(resolved, { recursive: true, force: true });
  }
});

async function browserApi(content, search = '') {
  const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = script.slice(script.indexOf('async function api('), script.indexOf('async function refresh('));
  const calls = [];
  const api = vm.runInNewContext(code + '; api;', {
    URL, URLSearchParams, Date, AbortSignal, location: { search },
    document: { querySelector: () => ({ content }) },
    fetch: async url => { calls.push(String(url)); return Response.json({ collectedAt: Date.now() }); }
  });
  return { api, calls };
}

test('the page reads live data from the configured Worker address', async () => {
  const { api, calls } = await browserApi('https://c13.example.workers.dev');
  await api();
  assert.equal(calls[0], 'https://c13.example.workers.dev/api/status');
});

test('the page reads from a local Worker only for localhost and ignores foreign ?api', async () => {
  const local = await browserApi('https://c13.example.workers.dev', '?api=http://127.0.0.1:8787');
  await local.api();
  assert.equal(local.calls[0], 'http://127.0.0.1:8787/api/status');
  const foreign = await browserApi('https://c13.example.workers.dev', '?api=https://evil.example');
  await foreign.api();
  assert.equal(foreign.calls[0], 'https://c13.example.workers.dev/api/status');
  const missing = await browserApi('');
  await assert.rejects(missing.api(), /адресу джерела/);
});

test('the map is loaded on demand and recreated after closing in WebKit', async () => {
  const source = await readFile(new URL('../public/generator.js', import.meta.url), 'utf8');
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<template id="map-template">\s*<iframe[^>]+src="https:\/\/svitlobot\.in\.ua\/map/);
  const nodes = {
    'report-note': {},
    'map-template': {
      content: { cloneNode: () => ({ remove() { delete nodes['outage-map']; } }) },
      after(frame) { nodes['outage-map'] = frame; }
    }
  };
  const context = {
    $: id => nodes[id], isReportTab: () => false,
    document: { querySelectorAll: () => [], documentElement: {classList: {toggle() {}}} }
  };
  const apply = vm.runInNewContext(source.slice(source.indexOf('function applyTab('), source.indexOf('function showTab(')) + '; applyTab;', context);
  context.tab = 'map';
  apply();
  const first = nodes['outage-map'];
  first.src = 'about:blank';
  context.tab = 'state';
  apply();
  assert.equal(nodes['outage-map'], undefined);
  context.tab = 'map';
  apply();
  assert.ok(nodes['outage-map']);
  assert.notEqual(nodes['outage-map'], first);
});
