'use strict';
const $ = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' });
const date = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit' });
const decimal = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 1 });
const STALE_AFTER_MS = 30 * 60000; // older data is "unknown" (keep equal to STALE_MS in lib/domain.mjs)
const WARN_AFTER_MS = 15 * 60000;  // the "Пройшло …" badge turns yellow
let snapshot = null, loading = false, requestVersion = 0, lastLoadedAt = 0, retries = 0;
let displayedMeasurementTime = null;
let displayedGridEvent = null;
let displayedGenerator = null;
// Display settings only. Energy per full cycle estimated from C13 Deye readings.
const BATTERY_CUTOFF_PERCENT = 6;
const GENERATOR_START_PERCENT = 10;
const BATTERY_DISCHARGE_KWH = 165;
const BATTERY_CHARGE_KWH = 170;
let batteryEnd = null;
function estimateBatteryEnd(data) {
  const {soc, batteryMode, batteryWatts, collectedAt} = data;
  const charging = batteryMode === 'charging';
  if (data.stale || (!charging && batteryMode !== 'discharging') ||
      ![soc,batteryWatts,collectedAt].every(Number.isFinite) ||
      soc < 0 || soc > 100 || batteryWatts === 0) return null;
  const percent = charging ? 100 - soc : soc - BATTERY_CUTOFF_PERCENT;
  if (percent <= 0) return null;
  // WorkerSync sends the magnitude for both modes, demo data can use signed watts.
  const energyWh = (charging ? BATTERY_CHARGE_KWH : BATTERY_DISCHARGE_KWH) * 1000 * percent / 100;
  return collectedAt + energyWh / Math.abs(batteryWatts) * 3600000;
}
const forecastDay = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Kyiv',year:'numeric',month:'2-digit',day:'2-digit'});
function forecastTime(at, now) {
  const today = forecastDay.format(now);
  const day = forecastDay.format(at);
  const tomorrow = new Date(Date.parse(today + 'T00:00:00Z') + 86400000).toISOString().slice(0,10);
  const prefix = day === today ? '' : day === tomorrow ? 'завтра, ' : date.format(at) + ', ';
  return 'До ' + prefix + clock.format(at);
}
function updateBatteryForecast() {
  const now = Date.now();
  const visible = batteryEnd && now >= batteryEnd.measuredAt &&
    now - batteryEnd.measuredAt <= STALE_AFTER_MS && batteryEnd.at > now &&
    Number.isFinite(new Date(batteryEnd.at).getTime());
  $('battery-forecast').hidden = !visible;
  if (!visible) return;
  const minutes = Math.floor((batteryEnd.at - now) / 60000);
  const hours = Math.floor(minutes / 60);
  const duration = [hours && hours + ' год.', minutes % 60 && minutes % 60 + ' хв.'].filter(Boolean).join(' ');
  $('battery-remaining').textContent = duration || 'менш ніж хвилину';
  $('battery-until').textContent = forecastTime(batteryEnd.at, now);
}

const isExample = () => $('view-mode').value !== 'live';
// First load: grey bars in the cards and bouncing bubbles instead of the cloud-delay note.
function setLoading(on) {
  document.querySelector('.cards')?.classList.toggle('skeleton', on);
  document.querySelector('.freshness')?.classList.toggle('loading', on);
}
// SVG elements have no `hidden` property, only the attribute, so it is toggled directly.
function setHidden(element, on) {
  if (element.toggleAttribute) element.toggleAttribute('hidden', on); else element.hidden = on;
}
function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
function unknown(message) {
  render({ station: snapshot?.station, stale: true, collectedAt: snapshot?.collectedAt, grid: 'unknown', output: 'unknown', soc: null, events: {} });
  notice(message);
}
function inverterState(data, stale) {
  if (stale || !['on', 'off'].includes(data.grid) || !['on', 'off'].includes(data.output)) return 'unknown';
  // This dashboard follows the building's ATS scheme: mains has priority.
  // Nonzero output telemetry alone does not establish that the ATS feeds the building from the inverter.
  if (data.grid === 'on') {
    if (data.batteryMode === 'charging') return 'charging';
    if (data.output === 'off') return 'off';
    // With mains present the inverter does not feed the residents: small battery discharge is internal inverter activity.
    if (['idle', 'discharging'].includes(data.batteryMode)) return 'standby';
    return 'unknown';
  }
  const watts = data.loadWatts;
  const hasLoad = typeof watts === 'number' && Number.isFinite(watts) && watts > 0;
  const noLoad = watts === 0;
  if (data.output === 'on' && hasLoad) return 'supplying';
  if (data.output === 'off' && hasLoad) return 'unknown';
  if (noLoad && data.batteryMode === 'charging') return 'charging';
  if (data.output === 'off') return 'off';
  if (noLoad && ['idle', 'discharging'].includes(data.batteryMode)) return 'standby';
  return 'unknown';
}
function measurementAge(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  if (timestamp > now) return 'Час вимірювання попереду годинника';
  const seconds = Math.floor((now - timestamp) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  // Zero parts are skipped ("3 год. 27 с.", not "3 год. 0 хв. 27 с.").
  return 'Пройшло ' + (hours ? hours + ' год. ' : '') + (minutes ? minutes + ' хв. ' : '') + seconds % 60 + ' с.';
}
// Тривалість події для рамки: <1 год "34 хв. 35 с.", <1 доби "5 год. 34 хв.", від доби "4 дні 3 год.", від 10 діб "12 днів".
function dayWord(n) {
  const last = n % 10, two = n % 100;
  return n + (last === 1 && two !== 11 ? ' день' : last >= 2 && last <= 4 && (two < 12 || two > 14) ? ' дні' : ' днів');
}
function eventAge(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > now) return '';
  const total = Math.floor((now - timestamp) / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor(total / 3600) % 24;
  const minutes = Math.floor(total / 60) % 60;
  if (days >= 10) return dayWord(days);
  if (days >= 1) return dayWord(days) + (hours ? ' ' + hours + ' год.' : '');
  if (hours) return hours + ' год.' + (minutes ? ' ' + minutes + ' хв.' : '');
  return (minutes ? minutes + ' хв. ' : '') + total % 60 + ' с.';
}
function updateMeasurementAge() {
  const element = $('data-elapsed');
  element.textContent = measurementAge(displayedMeasurementTime);
  element.hidden = !element.textContent;
  // Yellow once the data is older than 15 minutes (a normal delay is about 5 minutes).
  element.dataset.state = Number.isFinite(displayedMeasurementTime) && Date.now() - displayedMeasurementTime > WARN_AFTER_MS ? 'warn' : '';
}
function updateGridDuration() {
  const badge = $('grid-duration');
  const now = Date.now();
  const event = displayedGridEvent;
  const valid = event && Number.isFinite(event.at) && event.at > 0 && event.at <= event.measuredAt &&
    Number.isFinite(event.measuredAt) && now >= event.measuredAt && now - event.measuredAt <= STALE_AFTER_MS;
  badge.hidden = !valid;
  // Shown after the "З 15:23" part in one line; the headline ("Є" / "Немає") says what the time is about.
  badge.textContent = valid ? eventAge(event.at, now) : '';
  if (!valid) $('grid-event').hidden = true;
}
// Last generator run: "Запущено", "Зупинено" and how long it ran (still running: how long it has been running).
function updateGeneratorTimes() {
  const box = $('generator-times');
  const badge = $('generator-duration');
  const run = displayedGenerator;
  box.hidden = badge.hidden = !run;
  if (!run) { box.textContent = badge.textContent = ''; return; }
  const now = Date.now();
  const stamp = value => (date.format(value) !== date.format(now) ? date.format(value) + ', ' : '') + clock.format(value);
  // Same live counter as the mains badge: hours, minutes and seconds.
  const age = value => eventAge(value, now);
  if (run.state === 'off' && !run.stoppedAt) { box.hidden = badge.hidden = true; return; }
  const stopped = run.state === 'off';
  // One line "З 15:25 · 1 год. 7 хв. 19 с.": the headline ("Зупинений" / "Працює") says what the time is about.
  box.textContent = 'з ' + stamp(stopped ? run.stoppedAt : run.startedAt);
  badge.textContent = age(stopped ? run.stoppedAt : run.startedAt);
}
function measurementDateLabel(timestamp, now = Date.now()) {
  const calendar = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const day = value => {
    const parts = Object.fromEntries(calendar.formatToParts(value).map(p => [p.type, p.value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  };
  const today = day(now);
  const yesterday = new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  const measured = day(timestamp);
  // Today is not named: "Дані на 19:09"; other days: "Дані на вчора 22:51", "Дані на 19 жовтня 22:51".
  const label = measured === today ? '' : measured === yesterday ? 'вчора' :
    new Intl.DateTimeFormat('uk-UA', {
      timeZone: 'Europe/Kyiv', day: 'numeric', month: 'long',
      ...(measured.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {})
    }).format(timestamp);
  return 'Дані на ' + (label ? label + ' ' : '') + clock.format(timestamp);
}
function render(data, example = false) {
  displayedMeasurementTime = data.collectedAt ?? null;
  updateMeasurementAge();
  const stale = data.stale || !data.collectedAt || Date.now() - data.collectedAt > STALE_AFTER_MS;
  const grid = stale ? 'unknown' : data.grid;
  const output = stale ? 'unknown' : data.output;
  const soc = stale ? null : data.soc;
  $('station-name').textContent = data.station?.name || 'Чавдар 13';
  $('source-text').textContent = example ? 'Демонстрація' : stale ? 'Немає свіжих даних' : 'Deye Cloud';
  $('source-pill').dataset.state = example ? 'demo' : stale ? 'unknown' : 'on';
  $('data-time').textContent = data.collectedAt ? measurementDateLabel(data.collectedAt) : 'Очікуємо дані';
  $('grid-card').dataset.state = grid;
  setHidden($('grid-icon'), grid === 'on');
  setHidden($('grid-anim'), grid !== 'on');
  $('grid-value').textContent = ({ on: 'Є', off: 'Немає', unstable: 'Нестабільна', unknown: 'Невідомо' })[grid] || 'Невідомо';
  $('grid-detail').textContent = grid === 'on' ? 'Напруга є' :
    grid === 'off' ? 'Немає вхідної напруги' :
    grid === 'unstable' ? 'Перевірте стан фаз' : 'Немає актуальних показників';
  const voltage = data.gridVoltage;
  $('grid-load').hidden = !(grid === 'on' && Number.isFinite(voltage) && voltage > 0);
  $('grid-detail').hidden = !$('grid-load').hidden;
  $('grid-voltage').textContent = Number.isFinite(voltage) ? Math.round(voltage) : '—';
  const event = data.historyError || data.historyAvailable === false ? null :
    grid === 'on' ? data.events?.appeared : grid === 'off' ? data.events?.disappeared : null;
  // The event time is the exact time the C# app recorded (the status date in the sheet), shown as is, without any shift.
  const eventAt = event ? event.at : null;
  $('grid-event').hidden = !event;
  $('grid-event').textContent = event ? 'з ' +
    (date.format(eventAt) !== date.format(data.collectedAt) ? date.format(eventAt) + ', ' : '') + clock.format(Math.floor(eventAt / 60000) * 60000) : '';
  displayedGridEvent = event && !stale ? { at: eventAt, measuredAt: data.collectedAt, grid } : null;
  updateGridDuration();
  // Generator on the GEN input: shown only when the data says so (hidden when unknown or stale).
  const generator = stale ? 'unknown' : data.generator?.state;
  const generatorKnown = generator === 'on' || generator === 'starting' || generator === 'off';
  // The card appears once the station has reported generator data (stations without a generator never show it).
  if (generatorKnown) $('generator-card').dataset.seen = '1';
  // With stale data every tile is "unknown", so the generator tile stays too (otherwise it would vanish exactly when the link is lost).
  $('generator-card').hidden = !$('generator-card').dataset.seen && !stale;
  // "starting": the generator runs (voltage is present) but the inverter has not taken it yet, the battery still feeds the house.
  $('generator-card').dataset.state = generator === 'on' ? 'on' : generator === 'starting' ? 'unstable' : generatorKnown ? 'standby' : 'unknown';
  $('generator-value').textContent = generator === 'on' ? 'Працює' : generator === 'starting' ? 'Працює без навантаження' : generatorKnown ? 'Зупинений' : 'Невідомо';
  setHidden($('generator-icon'), generator === 'on' || generator === 'starting');
  setHidden($('generator-anim'), generator !== 'on' && generator !== 'starting');
  $('generator-load').hidden = generator !== 'on';
  const generatorWatts = data.generator?.powerW;
  $('generator-power').textContent = !Number.isFinite(generatorWatts) ? '—' :
    decimal.format(generatorWatts < 1000 ? generatorWatts : generatorWatts / 1000);
  $('generator-unit').textContent = Number.isFinite(generatorWatts) && generatorWatts < 1000 ? 'Вт' : 'кВт';
  $('generator-extra').textContent = Number.isFinite(data.generator?.voltageV) && data.generator.voltageV > 0 ? '· ' + Math.round(data.generator.voltageV) + ' В' : '';
  $('generator-detail').hidden = generator === 'on' || (generatorKnown && generator === 'off'); // power and voltage are in the metric row; a stopped generator needs no extra line
  $('generator-detail').textContent = generator === 'on' ? 'Напруга є'
    : generator === 'starting' ? 'Будинок поки живиться не від генератора'
    : generatorKnown ? '' : 'Немає актуальних показників';
  // Fuel in the tank (percent from the C# app): the tank fill follows the level, the colour shows how much is left.
  const fuelPercent = !stale && Number.isFinite(data.fuelPercent) ? Math.min(100, Math.max(0, data.fuelPercent)) : null;
  $('fuel').hidden = fuelPercent === null;
  if (fuelPercent !== null) {
    $('fuel').dataset.level = fuelPercent > 50 ? 'ok' : fuelPercent > 20 ? 'mid' : 'low';
    $('fuel').style?.setProperty('--fuel', String(fuelPercent / 100));
    $('fuel-pct').textContent = String(Math.round(fuelPercent));
    // Ready "lasts for" text from the sheet: a row "Вистачить приблизно на 5 год 10 хв" under the bar; hidden when there is none.
    const remaining = typeof data.fuelRemaining === 'string' ? data.fuelRemaining.trim() : '';
    $('fuel-left').hidden = !remaining;
    $('fuel-left-time').textContent = remaining;
  }
  displayedGenerator = !stale && generatorKnown && Number.isFinite(data.generator?.startedAt)
    ? { state: generator, startedAt: data.generator.startedAt, stoppedAt: data.generator.stoppedAt ?? null } : null;
  updateGeneratorTimes();
  const operation = inverterState(data, stale);
  $('output-card').dataset.state = ({ supplying: 'on', charging: 'on', standby: 'standby', off: 'off', unknown: 'unknown' })[operation];
  $('output-value').textContent = ({
    supplying: generator === 'on' ? 'Будинок живиться від генератора' : 'Будинок живиться від батареї',
    charging: 'Заряджає батарею',
    standby: 'Очікування',
    off: 'Немає напруги на виході',
    unknown: 'Стан невідомий'
  })[operation];
  // While the house is powered by the inverter the static icon becomes a small animated scene.
  const gears = operation === 'supplying' || operation === 'charging';
  setHidden($('inverter-icon'), gears);
  setHidden($('inverter-anim'), !gears);
  $('load').hidden = operation !== 'supplying';
  const watts = data.loadWatts;
  $('load-value').textContent = watts == null ? '—' :
    watts > 0 && watts < 1 ? '< 1' : decimal.format(watts < 1000 ? watts : watts / 1000);
  $('load-unit').textContent = watts != null && watts < 1000 ? 'Вт' : 'кВт';
  // With mains present the short headline ("Очікування", "Заряджає батарею") gets one line saying who feeds the house.
  // While the inverter feeds the house the headline already says it, so there is no extra line.
  // The headline already says "Немає напруги на виході": do not repeat it below.
  const mainsFeeds = (operation === 'standby' || operation === 'charging') && grid === 'on';
  const sourceLine = mainsFeeds ? 'Будинок живиться від мережі' : '';
  $('output-detail').hidden = operation === 'off' || (!sourceLine && output === 'on' && data.loadWatts != null);
  $('output-detail').textContent = sourceLine || (output === 'on' ? 'Напруга на виході є' : output === 'off' ? 'Напруги на виході немає' :
    output === 'unstable' ? 'Показники напруги нестабільні' : 'Недостатньо актуальних показників');
  // Discharge takes priority even when the last reading is still 100%.
  const charging = !stale && data.batteryMode === 'charging', discharging = !stale && data.batteryMode === 'discharging';
  $('battery-card').dataset.state = discharging ? 'unstable' : (charging || soc === 100) ? 'on' :
    soc == null ? 'unknown' : soc <= 20 ? 'off' : soc <= 40 ? 'unstable' : 'on';
  $('soc-value').textContent = soc == null ? '—' : decimal.format(soc);
  $('soc-percent').hidden = soc == null;
  $('battery-progress').hidden = soc == null;
  $('battery-progress').value = soc ?? 0;
  // Battery character replaces the static icon while charging (happy) or discharging (sleepy).
  setHidden($('battery-icon'), charging || discharging);
  setHidden($('battery-mascot'), !(charging || discharging));
  setHidden($('mascot-charging'), !charging);
  setHidden($('mascot-sleeping'), !discharging);
  $('battery-card').dataset.mascot = charging || discharging ? 'on' : '';
  // The level loops over the whole battery: from empty to full while charging, from full to empty while discharging.
  // The real charge is the number on the card; the animation only shows the direction.
  $('battery-mascot').dataset.dir = discharging ? 'down' : 'up';
  // Power is shown next to the mode only while the battery really charges or discharges.
  const batteryWatts = Number.isFinite(data.batteryWatts) && (data.batteryMode === 'charging' || data.batteryMode === 'discharging') ? Math.abs(data.batteryWatts) : null;
  const idleText = soc != null && soc >= 99 ? 'Повністю заряджена' : 'У режимі очікування';
  const modeText = (({ discharging: 'Розряджається', charging: 'Заряджається', idle: idleText, unknown: 'Стан заряду невідомий' })[data.batteryMode] || 'Стан заряду невідомий');
  $('battery-mode').textContent = stale ? 'Немає актуальних показників' : modeText;
  // With a real power the mode becomes the label of the same "metric row" the other cards use.
  $('battery-load').hidden = stale || batteryWatts === null;
  $('battery-load-value').textContent = batteryWatts === null ? '—' : decimal.format(batteryWatts < 1000 ? batteryWatts : batteryWatts / 1000);
  $('battery-load-unit').textContent = batteryWatts !== null && batteryWatts < 1000 ? 'Вт' : 'кВт';
  $('generator-start-percent').textContent = GENERATOR_START_PERCENT + '%';
  $('battery-cutoff').textContent = BATTERY_CUTOFF_PERCENT + '%';
  $('battery-forecast-label').textContent = charging ? 'До 100% залишилося приблизно' :
    'За такого споживання заряду до ' + BATTERY_CUTOFF_PERCENT + '% вистачить приблизно на';
  $('battery-forecast').dataset.mode = data.batteryMode;
  const forecastAt = stale ? null : estimateBatteryEnd(data);
  batteryEnd = forecastAt === null ? null : {at:forecastAt, measuredAt:data.collectedAt};
  updateBatteryForecast();
  $('battery-warning').hidden = !(!stale && grid === 'off' && data.batteryMode === 'discharging');
  // The logo and the garland of the New Year tree glow in the colour of the state: green (mains), amber (generator),
  // red (no power); no glow while unknown.
  const lamp = stale ? 'unknown' : grid === 'on' ? 'on' : generator === 'on' ? 'gen' : grid === 'off' ? 'off' : 'unknown';
  $('brandmark').dataset.state = lamp;
  $('xmas-tree').dataset.state = lamp;
  $('update-note').textContent = example ? 'Демонстраційні значення для перегляду оформлення' : '';
  notice(example ? 'Приклад відображення — це не поточні показники будинку.' :
    stale ? (data.collectedAt
      ? 'Немає зв’язку з інвертором. Можливо, у підвалі, де він встановлений, пропав інтернет. Останні дані були ' +
        (date.format(data.collectedAt) !== date.format(Date.now()) ? date.format(data.collectedAt) + ' ' : '') +
        'о ' + clock.format(data.collectedAt) + ', тому поточний стан світла невідомий.'
      : 'Немає даних від інвертора. Можливо, у підвалі, де він встановлений, пропав інтернет. Поточний стан світла невідомий.') :
    '');
}
function example(mode) {
  const now = Date.now();
  const mains = mode === 'on' || mode === 'standby';
  return { station: { name: 'Чавдар 13' }, collectedAt: now - (mode === 'stale' ? 1860000 : 300000),
    stale: mode === 'stale', grid: mains ? 'on' : 'off', output: mode === 'output-off' ? 'off' : 'on',
    allPhasesZero: !mains, gridVoltage: mains ? 231 : 0, soc: mode === 'on' ? 82 : mode === 'standby' ? 100 : mode === 'output-off' ? 10 : 61,
    batteryMode: mode === 'on' || mode === 'generator' ? 'charging' : ['standby', 'output-off'].includes(mode) ? 'idle' : 'discharging',
    generator: { state: mode === 'generator' ? 'on' : mode === 'generator-start' ? 'starting' : 'off',
      powerW: mode === 'generator' ? 22000 : 0, voltageV: mode === 'generator' || mode === 'generator-start' ? 235 : 0,
      startedAt: mode === 'generator' ? now - 2520000 : mode === 'generator-start' ? now - 120000 : now - 18000000,
      stoppedAt: mode === 'generator' || mode === 'generator-start' ? null : now - 11400000 },
    fuelPercent: mains ? 60 : 35,
    fuelRemaining: mains ? '9 год 4 хв' : '5 год 12 хв',
    loadWatts: mains || mode === 'output-off' ? 0 : 16800,
    batteryWatts: mode === 'on' || mode === 'generator' ? -33200 : ['standby', 'output-off'].includes(mode) ? 0 : 17100,
    events: { appeared: { at: now - 3600000 }, disappeared: { at: now - 10800000 } } };
}
async function api() {
  const source = new URL('/api/status', apiBase());
  let response;
  try { response = await fetch(source, { cache: 'no-store', signal: AbortSignal.timeout(45000) }); }
  catch (error) {
    throw new Error(error?.name === 'TimeoutError' ? 'Сервер не відповів вчасно. Спробуємо ще раз.' : 'Немає зв’язку із сервером даних. Перевірте інтернет.');
  }
  if (!response.ok) throw new Error('Не вдалося отримати дані. Спробуйте пізніше.');
  const data = await response.json();
  if (!data || !Number.isFinite(data.collectedAt)) throw new Error('Немає коректного часу вимірювання.');
  return data;
}
// Address of the Worker. For testing: ?api=http://127.0.0.1:8787 reads from a Worker running on this computer
// (wrangler dev). Only localhost is allowed.
function apiBase() {
  const query = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const local = query.get('api');
  const apiUrl = local && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(local) ? local
    : document.querySelector('meta[name="dashboard-api"]')?.content?.trim();
  if (!apiUrl) throw new Error('Не вказано адресу джерела даних.');
  return apiUrl;
}
// Technical works: while <html data-maintenance> is set the page calls no server (see also load() in generator.js).
async function refresh() {
  if (document.documentElement.hasAttribute('data-maintenance') || isExample() || loading) return;
  const version = requestVersion;
  loading = true; $('refresh').disabled = true; $('refresh').classList.add('spinning');
  // Skeleton only on the very first load: later refreshes keep the numbers on screen.
  if (!snapshot) { setLoading(true); $('data-time').textContent = 'Завантажуємо дані…'; }
  try {
    const data = await api();
    if (version !== requestVersion || isExample()) return;
    // Never show an older measurement than the one already on screen (different servers may answer out of order).
    if (snapshot && Number.isFinite(snapshot.collectedAt) && data.collectedAt < snapshot.collectedAt) return;
    snapshot = data; render(data);
    lastLoadedAt = Date.now(); retries = 0;
  } catch (error) {
    // After a failure try again a few times (10 s apart), then wait for the user.
    if (version === requestVersion && !isExample()) { unknown(error.message); if (retries++ < 3) setTimeout(refresh, 10000); }
  } finally {
    // An answer to an outdated request (the view was switched meanwhile) must not touch the state of the new one.
    if (version === requestVersion) { loading = false; $('refresh').disabled = false; $('refresh').classList.remove('spinning'); setLoading(false); }
  }
}
function showExample() {
  const mode = $('view-mode').value;
  setLoading(mode === 'loading');
  if (mode === 'loading') { render({ stale: true, collectedAt: null, grid: 'unknown', output: 'unknown', soc: null, events: {} }, true); $('generator-card').hidden = false; notice(''); $('data-time').textContent = 'Завантажуємо дані…'; }
  else render(example(mode), true);
}
function setServiceOpen(open) {
  $('service-open').setAttribute('aria-expanded', String(open));
  $('generator-actions').hidden = !open;
}
$('service-open').addEventListener('click', () => setServiceOpen($('generator-actions').hidden));
$('refresh').addEventListener('click', () => {
  setServiceOpen(false);
  if (isExample()) return showExample();
  // Data loaded less than 10 s ago are already fresh: only play a short spin, send nothing.
  if (!loading && Date.now() - lastLoadedAt < 10000) {
    $('refresh').classList.add('spinning');
    setTimeout(() => { if (!loading) $('refresh').classList.remove('spinning'); }, 700);
    return;
  }
  refresh();
});
$('view-mode').addEventListener('change', () => {
  requestVersion++;
  if (isExample()) showExample();
  else {
    // Back to real data: show what we already have, or the loading state, and ask for fresh data. No yellow message.
    loading = false;
    if (snapshot) { setLoading(false); render(snapshot); }
    else {
      setLoading(true);
      render({ stale: true, collectedAt: null, grid: 'unknown', output: 'unknown', soc: null, events: {} });
      notice(''); $('data-time').textContent = 'Завантажуємо дані…';
    }
    refresh();
  }
});
refresh();
// No periodic polling: data are loaded when the page opens, on the refresh button, and when the user comes back
// to the page after a while (at most once a minute), so an idle page makes no requests.
setInterval(() => { updateMeasurementAge(); updateGridDuration(); updateGeneratorTimes(); }, 1000);
setInterval(() => {
  updateBatteryForecast();
  if (!isExample() && snapshot && Date.now() - snapshot.collectedAt > STALE_AFTER_MS) render(snapshot);
}, 15000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastLoadedAt > 60000) refresh();
});


// Installed apps can restore a scrolled page. Keep the header outside the scroll flow.
function pinAppHeader() {
  const header = $('top-fixed');
  if (!header || !('ResizeObserver' in window)) return;
  const standalone = window.matchMedia('(display-mode: standalone)');
  const dashboard = header.parentElement;
  function measure() {
    dashboard.style.setProperty('--header-height', header.offsetHeight + 'px');
  }
  const observer = new ResizeObserver(measure);
  function sync() {
    const pinned = standalone.matches || navigator.standalone === true;
    dashboard.classList.toggle('app-pinned', pinned);
    if (pinned) {
      measure();
      observer.observe(header);
    } else {
      observer.disconnect();
      dashboard.style.removeProperty('--header-height');
    }
  }
  standalone.addEventListener('change', sync);
  sync();
}
pinAppHeader();

// A home-screen app may resume the previous document without navigating.
function watchBuild() {
  const current = document.querySelector('meta[name="c13-build"]')?.content;
  if (!current) return;
  const key = '_c13build';
  const initial = new URL(location.href);
  const attempted = initial.searchParams.get(key);
  if (attempted) {
    initial.searchParams.delete(key);
    history.replaceState(history.state, '', initial);
  }
  let checking = false;
  async function check() {
    if (checking || document.hidden || !navigator.onLine) return;
    checking = true;
    try {
      const response = await fetch('./version.txt?t=' + Date.now(), {
        cache: 'no-store', signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return;
      const latest = (await response.text()).trim();
      if (!/^[a-f0-9]{16}$/.test(latest) || latest === current || document.hidden) return;
      const next = new URL(location.href);
      next.searchParams.set(key, latest);
      location.replace(next.href);
    } catch { /* Keep the current view when the connection is unavailable. */ }
    finally { checking = false; }
  }
  document.addEventListener('visibilitychange', check);
  window.addEventListener('pageshow', event => { if (event.persisted) check(); });
  window.addEventListener('online', check);
  $('refresh').addEventListener('click', check);
  // Avoid a reload loop if the host is still serving the previous release.
  if (!attempted) check();
}
watchBuild();

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.warn('Ч13 PWA', error));
}

const installHelp = $('install-help');
const installPlatform = $('install-platform');
function showInstallSteps() {
  $('install-iphone').hidden = installPlatform.value !== 'iphone';
  $('install-android').hidden = installPlatform.value !== 'android';
}
function openInstallHelp() {
  installPlatform.value = 'iphone';
  showInstallSteps();
  installHelp.showModal();
  installHelp.scrollTop = 0;
}
installPlatform.addEventListener('change', showInstallSteps);
$('open-install-help').addEventListener('click', openInstallHelp);
$('close-install-help').addEventListener('click', () => installHelp.close());

// The announcement ID belongs to the message, independent of asset versions.
function initRelease() {
  const panel = $('release');
  if (!panel || document.documentElement.hasAttribute('data-maintenance')) return;
  const { release, until } = panel.dataset;
  if (!release || (until && Date.now() >= Date.parse(until))) return;
  const key = 'c13.lastReadRelease';
  const reopen = $('reopen-release');
  const ack = $('release-ack');
  let read = false;
  try {
    read = localStorage.getItem(key) === release;
  } catch { /* Storage can be disabled. Keep the dashboard usable. */ }
  panel.hidden = read;
  reopen.hidden = !read;
  reopen.addEventListener('click', () => {
    reopen.hidden = true;
    panel.hidden = false;
    $('release-heading').focus({ preventScroll: true });
    const header = document.querySelector('.top-fixed');
    window.scrollBy(0, panel.getBoundingClientRect().top - (header?.offsetHeight ?? 0) - 8);
  });
  const help = $('release-help');
  if (help) help.addEventListener('click', openInstallHelp);
  ack.addEventListener('click', () => {
    if (ack.disabled) return;
    ack.disabled = true;
    try { localStorage.setItem(key, release); } catch { /* Dismiss for this visit. */ }
    const hide = () => {
      panel.hidden = true;
      reopen.hidden = false;
      ack.disabled = false;
    };
    if (!panel.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return hide();
    const effect = panel.animate([
      { height: panel.offsetHeight + 'px', opacity: 1 },
      { height: '0px', opacity: 0 }
    ], { duration: 230, easing: 'ease-out' });
    effect.onfinish = effect.oncancel = hide;
  });
}
initRelease();

// ---- The "Графік" button at the mains icon: the block "Запланові відключення" (the same one the tab "Паливо та ТО"
// shows) in a window. It is requested only when the button is pressed; the Worker returns it already sanitized.
const SCHEDULE_TITLE = /^запланові відключення/i;
const SCHEDULE_WAIT_MS = 500;
let scheduleRequest = 0, scheduleTimer = 0;
function scheduleView(indicators) {
  const section = indicators?.sections?.find(item => SCHEDULE_TITLE.test(item.title));
  // The C# application adds the block only when it can also estimate the fuel.
  if (!section) return { html: '', message: 'Графік зараз недоступний.' };
  return { html: section.html, message: '' };
}
function showSchedule(view) {
  const body = $('schedule-body');
  if (view.html) body.innerHTML = view.html; else body.textContent = view.message;
}
async function openSchedule() {
  const request = ++scheduleRequest;
  clearTimeout(scheduleTimer);
  let opened = false;
  // The window opens with its text ready, so that it does not jump in front of the reader. Only a slow answer gets the
  // "loading" note first. A window the reader has already closed is not opened again.
  const show = view => {
    if (request !== scheduleRequest) return;
    clearTimeout(scheduleTimer);
    showSchedule(view);
    if (!opened) { opened = true; $('schedule-dialog').showModal(); }
  };
  // Demonstration views never call the server.
  if (isExample()) return show(scheduleView({ sections: [{ title: 'Запланові відключення',
    html: '🗓️ <b>Приклад (сьогодні)</b>\n🔴 08:00 - 12:00  <i>(4 год)</i>\n🔴 18:00 - 21:30  <i>(3 год 30 хв)</i>' }] }));
  scheduleTimer = setTimeout(show, SCHEDULE_WAIT_MS, { html: '', message: 'Завантажуємо графік…' });
  try {
    const response = await fetch(new URL('/api/generator-report', apiBase()), { cache: 'no-store', signal: AbortSignal.timeout(45000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    show(scheduleView(data.indicators));
  } catch {
    show({ html: '', message: 'Не вдалося отримати графік. Перевірте інтернет і відкрийте ще раз.' });
  }
}
$('open-schedule').addEventListener('click', openSchedule);
$('close-schedule').addEventListener('click', () => $('schedule-dialog').close());
// The dialog is an invisible layer over the whole screen with the visible window inside it, so a tap beside the window
// lands on the dialog itself. (iPhone Safari does not reliably turn a tap on ::backdrop into a click.) A drag that
// started in the window, such as selecting text, does not close it.
let pressedInWindow = false;
$('schedule-dialog').addEventListener('pointerdown', event => { pressedInWindow = event.target !== $('schedule-dialog'); });
$('schedule-dialog').addEventListener('click', event => {
  if (!pressedInWindow && event.target === $('schedule-dialog')) $('schedule-dialog').close();
});
