import { formatDuration, formatElapsed, formatKw, formatLiters, shortDate, fullDate, timeOf, dateOf, weekday, shiftDay, kyivToday, isDay, dayRange,
  buildRows, statusLabel } from './generator-lib.js';

// Tabs "Карта", "Паливо" and "Генератор" of the main page. Both are fed by one request (/api/generator-report),
// which is made only when one of these tabs is opened (the "Стан" tab does not need it).
const $ = id => document.getElementById(id);
const TABS = ['state', 'map', 'fuel', 'generator'];
// Only these tabs show the report of the generator.
const isReportTab = name => name === 'fuel' || name === 'generator';
const DEFAULT_DAYS = 7;
const RELOAD_AFTER_MS = 60000; // opening a tab again after this time asks for fresh data
let run = 0;            // a newer request cancels the older one
let tab = 'state';
let loadedAt = 0;       // when the report was last loaded
let loadedOnce = false;

// Ukrainian plural: 1 запуск, 2-4 запуски, 5+ і 11-14 запусків
function startsWord(n) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? 'запуск' : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'запуски' : 'запусків';
}
function apiBase() {
  const local = new URLSearchParams(location.search).get('api');
  // For testing: ?api=http://127.0.0.1:8787 (a Worker started on this computer). Only localhost is allowed.
  if (local && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(local)) return local;
  return document.querySelector('meta[name="dashboard-api"]')?.content?.trim() || '';
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function setNote(text, kind = '') {
  const note = $('report-note');
  note.textContent = text;
  note.dataset.kind = kind;
  note.hidden = !text || tab === 'state';
  note.dataset.has = text ? '1' : '';
}

// ---------- Journal ----------

const refuelMark = refuel => el('div', 'refuel', 'Заправка ' + timeOf(refuel.atLocal) + ' · ' + formatLiters(refuel.liters) + (refuel.by ? ' · ' + refuel.by : ''));

// expand: when only one day is shown, its sessions are opened at once.
function renderRow(row, maxMinutes, expand = false) {
  const item = el('li', 'day');
  item.dataset.status = row.status;
  const head = el('div', 'day-head');
  const date = el('div', 'day-date');
  date.append(el('b', '', shortDate(row.date)), el('span', 'weekday', weekday(row.date)));
  head.append(date);
  if (row.status !== 'ok') {
    head.append(el('div', 'day-empty', statusLabel(row.status)));
    item.append(head);
    for (const refuel of row.refuels) item.append(refuelMark(refuel));
    return item;
  }
  const bar = el('div', 'bar');
  const fill = el('span');
  fill.style.width = Math.min(100, row.minutes / maxMinutes * 100) + '%';
  bar.append(fill);
  const total = el('div', 'day-total', row.minutes ? formatDuration(row.minutes) : '—');
  const meta = el('div', 'day-meta', row.starts ? row.starts + ' ' + startsWord(row.starts) + ' · до ' + formatKw(row.peakW) : 'не працював');
  head.append(bar, total, meta);
  item.append(head);
  for (const refuel of row.refuels) item.append(refuelMark(refuel));
  if (row.sessions.length) {
    const details = el('details', 'sessions');
    details.open = expand;
    details.append(el('summary', '', 'Сеанси'));
    const list = el('ul', 'session-list');
    const longest = Math.max(1, ...row.sessions.map(s => s.minutes));
    for (const s of row.sessions) {
      const li = el('li', 'session');
      if (s.open) li.dataset.open = '1';
      const time = el('span', 's-time');
      time.append(el('b', '', timeOf(s.startLocal)), el('span', 's-arrow', '→'));
      time.append(el('b', '', s.open ? 'працює' : timeOf(s.endLocal)));
      if (!s.open && dateOf(s.endLocal) !== row.date) time.append(el('span', 's-next', shortDate(dateOf(s.endLocal))));
      const sBar = el('span', 's-bar');
      const sFill = el('i');
      sFill.style.width = Math.max(6, s.minutes / longest * 100) + '%';
      sBar.append(sFill);
      li.append(time, sBar, el('span', 's-dur', formatDuration(s.minutes)), el('span', 's-power', formatKw(s.peakW)));
      list.append(li);
    }
    details.append(list);
    item.append(details);
  }
  return item;
}

function skeletonRows(count) {
  return Array.from({ length: count }, () => {
    const item = el('li', 'day skeleton');
    const head = el('div', 'day-head');
    head.append(el('span', 'sk sk-date'), el('span', 'sk sk-bar'), el('span', 'sk sk-total'));
    item.append(head);
    return item;
  });
}
function setLoader(text) {
  $('loader').dataset.on = text ? '1' : '';
  if (text) $('loader-text').textContent = text;
}
function markActivePreset(from, to) {
  const length = dayRange(from, to).length;
  for (const button of document.querySelectorAll('[data-days]'))
    button.dataset.active = to === kyivToday() && Number(button.dataset.days) === length ? '1' : '';
}

// ---------- Fuel and service indicators ----------

const INDICATOR_STALE_MIN = 30;
let indicatorsAt = null;
// "Пораховано …" line: under an hour the seconds tick live, later minutes/hours as before.
function indicatorsAgeText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + ' с';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' хв ' + seconds % 60 + ' с';
  return formatElapsed(seconds / 60);
}
function updateIndicatorsAge() {
  const at = $('ind-at');
  if (indicatorsAt === null || !at.textContent) return;
  const ms = Date.now() - indicatorsAt;
  const when = new Date(indicatorsAt).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  at.textContent = 'Пораховано ' + when + ' · ' + indicatorsAgeText(ms) + ' тому';
  at.dataset.kind = ms / 60000 > INDICATOR_STALE_MIN ? 'stale' : '';
}
setInterval(updateIndicatorsAge, 1000);
// The sections come from the Worker already cleaned (b/i/u/blockquote and t.me links only), so innerHTML is safe here.
function renderIndicators(indicators) {
  const list = $('ind-list');
  const at = $('ind-at');
  list.replaceChildren();
  at.textContent = '';
  at.dataset.kind = '';
  indicatorsAt = null;
  if (!indicators) {
    list.append(el('p', 'ind-empty', 'Показники ще не надходили.'));
    return;
  }
  indicatorsAt = indicators.at;
  at.textContent = ' ';
  updateIndicatorsAge();
  for (const section of indicators.sections) {
    const box = el('section', 'ind');
    const title = el('h3', 'ind-title', section.title);
    const body = el('div', 'ind-body');
    body.innerHTML = section.html;
    box.append(title, body);
    list.append(box);
  }
}

// ---------- Loading ----------

function render(data, from, to) {
  markActivePreset(from, to);
  renderIndicators(data.indicators);
  $('period-total').textContent = formatDuration(data.totalMinutes);
  $('period-starts').textContent = String(data.totalStarts);
  const rows = buildRows(from, to, data);
  const maxMinutes = Math.max(60, ...rows.map(r => r.minutes));
  $('days').replaceChildren(...rows.map(row => renderRow(row, maxMinutes, rows.length === 1)));
}

async function fetchReport(base, from, to) {
  let response;
  try { response = await fetch(base + '/api/generator-report?from=' + from + '&to=' + to, { cache: 'no-store' }); }
  catch { throw new Error('Немає зв’язку із сервером. Перевірте інтернет і спробуйте ще раз.'); }
  let data = null;
  try { data = await response.json(); } catch { /* handled below */ }
  if (!response.ok || !data) throw new Error((data && data.error) || 'Сервер повернув помилку (HTTP ' + response.status + ').');
  return data;
}

async function load(from, to) {
  if (document.documentElement.hasAttribute('data-maintenance')) return; // technical works: no requests
  const mine = ++run;
  const base = apiBase();
  if (!base) { setNote('Не вказано адресу сервера.', 'error'); return; }
  $('apply').disabled = true;
  loadedPeriod = from + '|' + to;
  syncApply();
  markActivePreset(from, to);
  setLoader('Завантажую дані…');
  setNote('');
  $('analysis').dataset.state = 'loading';
  try {
    const data = await fetchReport(base, from, to);
    if (mine !== run) return;
    render(data, from, to);
    loadedAt = Date.now();
    loadedOnce = true;
    $('analysis').dataset.state = 'ready';
  } catch (error) {
    if (mine !== run) return;
    setNote(error.message, 'error');
    $('analysis').dataset.state = 'error';
    $('days').replaceChildren();
    $('ind-list').replaceChildren(el('p', 'ind-empty', 'Не вдалося завантажити показники.'));
  } finally {
    if (mine === run) { $('apply').disabled = false; setLoader(''); }
  }
}

// ---------- Period controls ----------

function readPeriod() {
  const from = $('from').value;
  const to = $('to').value;
  if (!isDay(from) || !isDay(to) || from > to) { setNote('Вкажіть коректний період.', 'error'); return null; }
  if (to > kyivToday()) { setNote('Кінець періоду не може бути в майбутньому.', 'error'); return null; }
  if (shiftDay(from, 31) <= to) { setNote('Період не може бути більшим за 31 день.', 'error'); return null; }
  return { from, to };
}
function preset(days) {
  const to = kyivToday();
  $('to').value = to;
  $('from').value = shiftDay(to, -(days - 1));
  load($('from').value, $('to').value);
}
const reload = () => load($('from').value, $('to').value);

// The "Показати" button is needed only when the dates were changed by hand: presets and the loaded period need no button.
let loadedPeriod = '';
function syncApply() { $('apply').hidden = $('from').value + '|' + $('to').value === loadedPeriod; }

// ---------- The map on the whole screen ----------

// Only classes change, so the frame is not reloaded. The "back" button of the phone and Esc close the full screen too.
function setMapFull(on) {
  document.querySelector('.map-panel').classList.toggle('is-full', on);
  document.documentElement.classList.toggle('map-full-open', on);
  $('map-full').textContent = on ? '✕ Закрити' : '⤢ На весь екран';
  $('map-full').setAttribute('aria-pressed', String(on));
}
const mapIsFull = () => $('map-full').getAttribute('aria-pressed') === 'true';
function openMapFull() {
  if (mapIsFull()) return;
  history.pushState({ mapFull: true }, '');
  setMapFull(true);
}
function startMapFull() {
  $('map-full').addEventListener('click', () => (mapIsFull() ? history.back() : openMapFull()));
  window.addEventListener('popstate', () => { if (mapIsFull()) setMapFull(false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && mapIsFull()) history.back(); });
}

// ---------- Tabs ----------

function tabFromHash() {
  const name = location.hash.slice(1);
  return TABS.includes(name) ? name : 'state';
}
// Shows the panes of the current tab.
function applyTab() {
  for (const button of document.querySelectorAll('[data-tab]')) button.setAttribute('aria-selected', String(button.dataset.tab === tab));
  for (const pane of document.querySelectorAll('[data-pane]')) pane.hidden = pane.dataset.pane !== tab;
  $('report-note').hidden = !isReportTab(tab) || !$('report-note').dataset.has;
  // The map is a foreign page with a robot check: load it only when somebody opens its tab.
  const map = $('outage-map');
  if (tab === 'map' && !map.getAttribute('src')) map.src = map.dataset.src;
}
function showTab(name, updateAddress = true) {
  tab = name;
  applyTab();
  if (updateAddress) {
    try { history.replaceState(null, '', name === 'state' ? location.pathname + location.search : '#' + name); } catch { /* the address stays as it is */ }
  }
  // Data of the report are loaded when its tab is opened for the first time and again when they are older than a minute.
  if (isReportTab(name) && (!loadedOnce || Date.now() - loadedAt > RELOAD_AFTER_MS)) reload();
}

function start() {
  const today = kyivToday();
  $('to').max = today;
  $('from').max = today;
  $('to').value = today;
  $('from').value = shiftDay(today, -(DEFAULT_DAYS - 1));
  $('days').replaceChildren(...skeletonRows(2));
  $('apply').hidden = true;

  // A press on the tab "Карта" opens the map on the whole screen at once; "Закрити" leaves the tab with the usual map.
  for (const button of document.querySelectorAll('[data-tab]')) button.addEventListener('click', () => {
    showTab(button.dataset.tab);
    if (button.dataset.tab === 'map') openMapFull();
  });
  // The link on the generator card (#fuel) and the browser's back button change the address: follow it.
  window.addEventListener('hashchange', () => showTab(tabFromHash(), false));

  $('controls').addEventListener('submit', event => {
    event.preventDefault();
    const period = readPeriod();
    if (period) load(period.from, period.to);
  });
  $('from').addEventListener('input', syncApply);
  $('to').addEventListener('input', syncApply);
  for (const button of document.querySelectorAll('[data-days]')) button.addEventListener('click', () => preset(Number(button.dataset.days)));
  // The refresh button of the page header reloads the report when one of its tabs is open (the state is refreshed by app.js).
  $('refresh').addEventListener('click', () => { if (isReportTab(tab)) reload(); });

  startMapFull();
  showTab(tabFromHash(), false);
}
start();
