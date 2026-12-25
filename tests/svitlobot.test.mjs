import test from 'node:test';
import assert from 'node:assert/strict';
import { createLock, handle, tick } from '../lib/svitlobot.mjs';

// A Durable Object storage, a clock with timers and a fake SvitloBot: nothing is sent anywhere.
// Storage calls are asynchronous, so calls made at the same moment really do interleave.
// saveTakes(n): how long the n-th save lasts; it may throw to make that save fail.
function world(initial = {}, { saveTakes = () => 0, lock = createLock() } = {}) {
  let saves = 0;
  const saved = new Map(Object.entries(initial));
  const storage = {
    get: async key => structuredClone(saved.get(key)),
    put: async (key, value) => { now += saveTakes(++saves); saved.set(key, structuredClone(value)); }
  };
  const sent = [], timers = [];
  let now = 0, code = 200, gate = null;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const call = (status = null) => tick({ SVITLOBOT_CHANNEL_KEY: 'dummy' }, storage, status, {
    lock, clock: () => now,
    sleep: ms => new Promise(resolve => timers.push({ at: now + ms, resolve })),
    send: async url => {
      sent.push({ action: url.pathname.slice(1), at: now });
      if (gate) await gate;
      return new Response('ok', { status: code });
    }
  });
  // Moves the clock forward, waking the waiting calls on the way.
  const advance = async to => {
    for (;;) {
      await flush();
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > to) break;
      // Timers due at the same moment wake together, before any of those calls goes on.
      const due = timers[0].at;
      now = Math.max(now, due);
      while (timers.length && timers[0].at === due) timers.shift().resolve();
    }
    now = Math.max(now, to);
    await flush();
  };
  // A call made at the given moment.
  const at = async (ms, status) => { await advance(ms); const result = call(status); await flush(); return { result }; };
  const run = async (ms, status) => (await at(ms, status)).result;
  // Holds every request to SvitloBot "on the way" until the returned function is called.
  const holdRequests = () => { let release; gate = new Promise(resolve => { release = resolve; }); return () => { gate = null; release(); }; };
  return { call, at, run, advance, sent, saved, timers, holdRequests, answer: value => { code = value; },
    actions: () => sent.map(s => s.action) };
}
const on = measuredAt => ({ gridStatus: 1, measuredAt });
const off = measuredAt => ({ gridStatus: 0, measuredAt });

test('one authenticated address: a plain call, or a call with the status', async () => {
  const runs = [];
  const env = { CRON_SECRET: 'cron', SVITLOBOT_CHANNEL_KEY: 'main',
    PINGER: { getByName(name) { assert.equal(name, 'main-14496'); return { run: status => { runs.push(status); return { ok: true }; } }; } } };
  const call = async (path, headers, body) => (await handle(new Request('https://example.org/api/svitlobot/' + path,
    { method: 'POST', headers, body }), env)).status;
  const auth = { 'X-Cron-Secret': 'cron' };
  const json = { ...auth, 'Content-Type': 'application/json; charset=utf-8' };
  assert.equal(await call('ping', {}), 403);
  assert.equal(await call('report', auth), 404);
  assert.equal(await call('ping', auth), 200);
  assert.equal(await call('ping', json, '{"gridStatus":0,"measuredAt":1000}'), 200);
  assert.equal(await call('ping', json, '{"gridStatus":2,"measuredAt":1000}'), 400);
  assert.equal(await call('ping', json, '{"gridStatus":1,"measuredAt":' + (Date.now() + 3600_000) + '}'), 400);
  assert.equal(await call('ping', json, 'not json'), 400);
  assert.deepEqual(runs, [null, off(1000)]);
});

test('switching over while the light is off sends nothing until the light is back', async () => {
  // Leftovers of the previous version of the object must not produce a ping.
  const w = world({ state: { reading: on(1), needsOff: true } });
  assert.equal((await w.run(0)).action, 'awaiting-status');
  assert.equal((await w.run(60_000, off(100))).action, 'offline');
  assert.equal((await w.run(120_000)).action, 'offline');
  assert.deepEqual(w.sent, []);
  assert.equal((await w.run(180_000, on(200))).action, 'channelPing');
  assert.equal((await w.run(241_000)).action, 'channelPing');
  assert.deepEqual(w.actions(), ['channelPing', 'channelPing']);
});

test('two calls at the same moment send one request', async () => {
  const w = world({ bot: { status: on(1) } });
  const results = await Promise.all([w.call(), w.call(), w.call(on(2))]);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(results.map(r => r.action).sort(), ['channelPing', 'rate-limited', 'rate-limited']);
});

test('two calls waiting for the end of the cooldown wake together and send one request', async () => {
  const w = world();
  await w.run(0, on(1));
  const first = await w.at(55_000), second = await w.at(55_000, on(2));
  assert.equal(w.timers.length, 2);
  await w.advance(61_000);
  const actions = (await Promise.all([first.result, second.result])).map(r => r.action).sort();
  assert.deepEqual(actions, ['channelPing', 'rate-limited']);
  assert.deepEqual(w.sent.map(s => s.at), [0, 60_500]);
});

test('a status that changes during the wait is the one that gets sent', async () => {
  const w = world();
  await w.run(0, on(1));
  const cron = await w.at(52_000);             // waits, the light was on when it came
  const csharp = await w.at(55_000, off(2));   // C# reports that the light has gone
  await w.advance(61_000);
  assert.deepEqual(w.actions(), ['channelPing', 'channelPingOff']); // no extra "on" after the light went out
  assert.equal(w.sent[1].at, 60_500);
  assert.deepEqual([(await cron.result).action, (await csharp.result).action], ['channelPingOff', 'rate-limited']);

  // And the other way round: the light comes back while a call is waiting to report "off".
  const back = world();
  await back.run(0, on(1));
  const waitingOff = await back.at(55_000, off(2));
  await back.at(57_000, on(3));
  await back.advance(61_000);
  assert.deepEqual(back.actions(), ['channelPing', 'channelPing']);
  assert.equal((await waitingOff.result).action, 'channelPing');
});

test('a status that changes while the request is on its way is kept and reported next', async () => {
  const w = world();
  const release = w.holdRequests();
  const first = await w.at(0, on(1));
  const during = await w.run(1_000, off(2));   // not blocked by the request in flight
  assert.equal(during.action, 'rate-limited');
  release();
  assert.equal((await first.result).action, 'channelPing');
  assert.deepEqual(w.saved.get('bot').status, off(2));
  assert.equal((await w.run(61_000)).action, 'channelPingOff');
});

test('an early call waits at most 10 s, otherwise it skips at once', async () => {
  const w = world();
  await w.run(0, on(1));
  assert.equal((await w.run(30_000)).action, 'rate-limited');
  assert.equal(w.timers.length, 0);
  const near = await w.at(50_500);             // exactly 10 s early
  assert.equal(w.timers.length, 1);
  await w.advance(60_500);
  assert.equal((await near.result).action, 'channelPing');
});

test('the cooldown is counted from the moment the request leaves, not from the reservation', async () => {
  const w = world({ bot: { status: on(1) } }, { saveTakes: () => 300 });
  await w.run(0);
  assert.equal(w.sent[0].at, 300);
  assert.equal(w.saved.get('bot').attemptAt, 300);
  const next = await w.at(60_000);
  await w.advance(120_000);
  await next.result;
  assert.ok(w.sent[1].at - w.sent[0].at >= 60_500);
});

test('a result that cannot be saved does not bring the next ping closer', async () => {
  const w = world({ bot: { status: on(1) } }, { saveTakes: save => {
    if (save === 2) throw new Error('storage'); // saving the result fails
    return save === 1 ? 800 : 0;                // the reservation itself is saved slowly
  } });
  await assert.rejects(w.call());
  const next = await w.at(55_000);
  await w.advance(70_000);
  await next.result;
  assert.ok(w.sent[1].at - w.sent[0].at >= 60_500);
});

test('"off" is retried until accepted; older data is ignored, equally new data is taken; no age limit', async () => {
  const w = world();
  await w.run(0, on(10));
  await w.run(1_000, on(5));                   // older: ignored
  await w.run(2_000, off(10));                 // the same measurement time: taken
  assert.deepEqual(w.saved.get('bot').status, off(10));
  w.answer(429);
  assert.equal((await w.run(61_000)).ok, false);
  assert.equal((await w.run(91_000)).previous.httpStatus, 429); // failures keep the cooldown too
  w.answer(200);
  assert.equal((await w.run(122_000)).action, 'channelPingOff');
  assert.equal((await w.run(183_000)).action, 'offline');
  assert.equal((await w.run(244_000, on(30))).action, 'channelPing');
  assert.equal((await w.run(36_000_000)).action, 'channelPing'); // hours without data: the last status stays
  assert.deepEqual(w.actions(), ['channelPing', 'channelPingOff', 'channelPingOff', 'channelPing', 'channelPing']);
});
