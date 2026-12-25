import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// The "Графік" button of the mains card (the end of public/app.js).
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('const SCHEDULE_TITLE'));
const NOW = Date.parse('2026-12-25T20:40:00+02:00');
const report = (at = NOW - 120000) => ({ indicators: { at, sections: [
  { title: 'Стан по паливу після заправки', html: 'fuel' },
  { title: 'Запланові відключення', html: '🔴 11:30 - 21:30' }
] } });

function page({ example = false, answer = () => Response.json(report()) } = {}) {
  const elements = new Map(), calls = [], timers = new Map();
  let timerId = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', hidden: false, dataset: {}, listeners: {}, opened: 0,
      addEventListener(type, handler) { this.listeners[type] = handler; }, showModal() { this.opened++; },
      closed: 0, close() { this.closed++; }, getBoundingClientRect: () => ({ left: 100, right: 500, top: 100, bottom: 400 }) });
    return elements.get(id);
  };
  class Clock extends Date { static now() { return NOW; } }
  const format = options => new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', ...options });
  vm.runInNewContext(code, {
    $: element, Date: Clock, URL, AbortSignal, STALE_AFTER_MS: 30 * 60000,
    clock: format({ hour: '2-digit', minute: '2-digit' }), date: format({ day: '2-digit', month: '2-digit' }),
    isExample: () => example, apiBase: () => 'https://c13.example.workers.dev',
    setTimeout: (run, ms, ...args) => { timers.set(++timerId, () => run(...args)); return timerId; },
    clearTimeout: id => timers.delete(id),
    fetch: async url => { calls.push(String(url)); return answer(); }
  });
  const elapse = () => { for (const [id, run] of [...timers]) { timers.delete(id); run(); } };
  return { element, calls, timers, elapse, open: () => element('open-schedule').listeners.click() };
}

test('nothing is requested until the button is pressed; then the planned outages block is shown', async () => {
  const p = page();
  assert.equal(p.calls.length, 0);
  await p.open();
  assert.deepEqual(p.calls, ['https://c13.example.workers.dev/api/generator-report']);
  assert.equal(p.element('schedule-dialog').opened, 1);
  assert.equal(p.element('schedule-body').innerHTML, '🔴 11:30 - 21:30');
});

test('a missing block and a failed request get a plain message', async () => {
  const none = page({ answer: () => Response.json({ indicators: null }) });
  await none.open();
  assert.equal(none.element('schedule-body').textContent, 'Графік зараз недоступний.');

  const failed = page({ answer: () => new Response('no', { status: 503 }) });
  await failed.open();
  assert.match(failed.element('schedule-body').textContent, /^Не вдалося отримати графік/);
});

test('a quick answer opens the window with the text ready; a slow one shows "loading" first', async () => {
  const quick = page();
  await quick.open();
  assert.equal(quick.element('schedule-dialog').opened, 1);
  assert.equal(quick.timers.size, 0); // the "loading" note was cancelled: it never appears

  let answer;
  const slow = page({ answer: () => new Promise(resolve => { answer = resolve; }) });
  const opening = slow.open();
  assert.equal(slow.element('schedule-dialog').opened, 0);
  slow.elapse();
  assert.equal(slow.element('schedule-dialog').opened, 1);
  assert.equal(slow.element('schedule-body').textContent, 'Завантажуємо графік…');
  answer(Response.json(report()));
  await opening;
  assert.equal(slow.element('schedule-body').innerHTML, '🔴 11:30 - 21:30');
  assert.equal(slow.element('schedule-dialog').opened, 1); // not opened a second time, even if it was closed meanwhile
});

test('a click outside the window closes it, a click inside does not', () => {
  const p = page();
  const dialog = p.element('schedule-dialog');
  const click = (down, up = down) => {
    dialog.listeners.pointerdown({ target: down.target ?? dialog, clientX: down.x, clientY: down.y });
    dialog.listeners.click({ target: up.target ?? dialog, clientX: up.x, clientY: up.y });
  };
  click({ x: 300, y: 250 });                      // the window's own padding
  click({ x: 300, y: 250, target: {} });          // the text inside
  click({ x: 300, y: 250 }, { x: 20, y: 20 });    // a drag that started inside
  assert.equal(dialog.closed, 0);
  click({ x: 20, y: 20 });
  assert.equal(dialog.closed, 1);
});

test('a demonstration view shows a sample and calls no server', async () => {
  const p = page({ example: true });
  await p.open();
  assert.equal(p.calls.length, 0);
  assert.match(p.element('schedule-body').innerHTML, /Приклад/);
});
