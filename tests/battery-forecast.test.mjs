import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const src = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
function setup() {
  const elements = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, {dataset:{}});
    return elements.get(id);
  }
  let now = Date.parse('2027-01-02T21:52:00+02:00');
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({Date:Clock, Intl, URL, document:{
    getElementById:get, querySelector:()=>({content:'local'})}});
  const run = s => vm.runInContext(s,context);
  run(src.slice(0,src.indexOf('async function api(')));
  context.data = {...run("example('off')"), collectedAt:now-120000, soc:56, batteryWatts:16500};
  return {get,run,advance:ms=>now+=ms};
}
test('C13 discharge uses battery power and the same 6% cutoff as the warning',()=>{
  const {get,run,advance}=setup();
  run('render(data)');
  assert.equal(get('battery-forecast').hidden,false);
  assert.equal(get('battery-cutoff').textContent,'6%');
  assert.equal(get('generator-start-percent').textContent,'10%');
  assert.equal(get('battery-remaining').textContent,'4 год. 58 хв.');
  assert.equal(get('battery-until').textContent,'До завтра, 02:50');
  advance(60000);
  run('updateBatteryForecast()');
  assert.equal(get('battery-remaining').textContent,'4 год. 57 хв.');
  advance(30*60000);
  run('updateBatteryForecast()');
  assert.equal(get('battery-forecast').hidden,true);
});
test('C13 charge to 100% handles positive WorkerSync power and signed demo power',()=>{
  const {get,run}=setup();
  for(const watts of [17000,-17000]){
    run("render({...data,batteryMode:'charging',soc:90,batteryWatts:"+watts+"})");
    assert.equal(get('battery-forecast').hidden,false);
    assert.equal(get('battery-remaining').textContent,'58 хв.');
    assert.equal(get('battery-until').textContent,'До 22:50');
    assert.equal(get('battery-warning').hidden,true);
  }
  run("render(example('generator'))");
  assert.equal(get('battery-forecast').dataset.mode,'charging');
  assert.equal(get('battery-forecast').hidden,false);
});
test('C13 hides invalid, stale, idle and completed forecasts',()=>{
  const {get,run}=setup();
  for(const patch of [{soc:6},{soc:4},{batteryMode:'charging',soc:100},{batteryMode:'idle'},
    {stale:true},{soc:null},{batteryWatts:null},{batteryWatts:0}]){
    run('render({...data,...'+JSON.stringify(patch)+'})');
    assert.equal(get('battery-forecast').hidden,true);
  }
});
