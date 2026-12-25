// SvitloBot pinger. The C# application (ScheduleDisconnectLight) sends the status right after it has read Deye;
// cron-job.org calls the same address every minute without a body, and the last status is repeated.
// The status is remembered in the Durable Object, not read from KV: KV may return an old value for a minute or more.
// There is deliberately no age limit: without new data the last known status stays.

const MIN_GAP_MS = 60_500;    // SvitloBot takes one ping a minute; half a second of reserve for the network
const WAIT_LIMIT_MS = 10_000; // a call that comes a little early waits instead of skipping the ping
const SEND_RESERVE_MS = 1_000; // the reservation is dated ahead: if saving the result fails, the gap still holds

// One task at a time. The Durable Object lets other requests in while one of them waits, so every
// "read, decide, reserve" step has to go through this.
export function createLock() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

function matches(actual, expected) {
  if (!expected || !actual || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// null: a call without a status; undefined: a status that cannot be accepted.
function readStatus(text, now) {
  if (!text.trim()) return null;
  try {
    const { gridStatus, measuredAt } = JSON.parse(text);
    // A measurement from the future would block every later one.
    if ([0, 1].includes(gridStatus) && Number.isSafeInteger(measuredAt) && measuredAt > 0 && measuredAt <= now + 5 * 60_000)
      return { gridStatus, measuredAt };
  } catch { /* not JSON */ }
  return undefined;
}

export async function handle(request, env) {
  const reply = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  const path = new URL(request.url).pathname;
  if (path !== '/api/svitlobot/ping') return reply(404, { error: 'NOT_FOUND' });
  if (request.method !== 'POST') return reply(405, { error: 'POST_ONLY' });
  if (!matches(request.headers.get('X-Cron-Secret'), env.CRON_SECRET))
    return reply(403, { error: 'FORBIDDEN' });
  if (!env.SVITLOBOT_CHANNEL_KEY) return reply(503, { error: 'NOT_CONFIGURED' });
  let status = null;
  if (request.headers.get('Content-Type')?.includes('application/json')) {
    status = readStatus(await request.text(), Date.now());
    if (status === undefined) return reply(400, { error: 'BAD_STATUS' });
  }
  try {
    const result = await env.PINGER.getByName('main-14496').run(status);
    return reply(result.ok ? 200 : 503, result);
  } catch {
    return reply(503, { error: 'WORKER_ERROR' });
  }
}

export async function tick(env, storage, status, { lock, clock = Date.now, send = fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  // Whatever an earlier version of this object remembered (under another storage key) is ignored: after an upgrade
  // nothing is sent until the C# application reports the status itself.
  const load = async () => await storage.get('bot') ?? {};
  // Saved before any waiting. A newer or equally new measurement replaces the remembered one.
  if (status) await lock(async () => {
    const state = await load();
    if (!state.status || status.measuredAt >= state.status.measuredAt) await storage.put('bot', { ...state, status });
  });

  let waited = 0;
  for (;;) {
    // The last check and the reservation are one step: of two calls at the same moment only one may send.
    // The status is read again each time, so a change that arrived during the wait is what gets sent.
    const step = await lock(async () => {
      const state = await load();
      if (!state.status) return { result: { ok: true, action: 'awaiting-status' } };
      const { gridStatus } = state.status;
      // "Off" is reported once, and only after this object has reported "on" itself.
      if (!gridStatus && !state.needsOff) return { result: { ok: true, action: 'offline' } };
      const now = clock();
      const wait = state.attemptAt === undefined ? 0 : state.attemptAt + MIN_GAP_MS - now;
      if (wait > 0) return { wait, previous: state.lastResult };
      await storage.put('bot', { ...state, attemptAt: now + SEND_RESERVE_MS, needsOff: gridStatus ? true : state.needsOff });
      return { gridStatus };
    });
    if (step.result) return step.result;
    if (step.wait === undefined) return ping(step.gridStatus);
    waited += step.wait;
    if (waited > WAIT_LIMIT_MS) return { ok: true, action: 'rate-limited', previous: step.previous };
    await sleep(step.wait);
  }

  // Sent outside the lock, so a new status is taken while the request is on its way.
  async function ping(gridStatus) {
    const action = gridStatus ? 'channelPing' : 'channelPingOff';
    const url = new URL('https://api.svitlobot.in.ua/' + action);
    url.search = new URLSearchParams({ channel_key: env.SVITLOBOT_CHANNEL_KEY, device: 'd-00000013', model: 'Deye Worker', app: '1.0' });
    const sentAt = clock(); // the moment the request leaves: the next cooldown counts from here
    let result;
    try {
      const response = await send(url, { redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { 'User-Agent': 'C13SvitloBot/1.0' } });
      const httpStatus = response.status;
      const text = (await response.text()).trim();
      const data = text.startsWith('{') ? JSON.parse(text) : {};
      const ok = [200, 202].includes(httpStatus) && !/^(error|false|failed|not ok|<)/i.test(text)
        && !data.error && data.ok !== false && data.success !== false && data.status !== 'error';
      result = { action, ok, httpStatus, at: sentAt };
      if (!ok) result.reason = /key|ключ/i.test(text) ? 'KEY_REJECTED'
        : /limit|minute/i.test(text) ? 'API_LIMIT' : 'API_REJECTED';
    } catch (err) {
      result = { action, ok: false, error: 'REQUEST_UNCONFIRMED', at: sentAt,
        reason: err?.name === 'TimeoutError' ? 'TIMEOUT' : 'FETCH_ERROR' };
    }
    await lock(async () => {
      const state = await load(); // read again: the status may have changed meanwhile
      await storage.put('bot', { ...state, attemptAt: sentAt, lastResult: result,
        needsOff: result.ok && !gridStatus ? false : state.needsOff });
    });
    return result;
  }
}
