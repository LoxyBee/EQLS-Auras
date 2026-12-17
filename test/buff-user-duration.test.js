'use strict';
/**
 * Hand-set buff length (Buff Tracker -> "Buffs that landed on you" -> Set length). The app's own
 * timer (base x mote rank x AA, songs snapped to 6s) can't always match the game, so a player can
 * type the real length: it is used as-is, survives a relaunch's rebuild-from-install, applies to
 * the timer running right now (keeping time already elapsed), and "Automatic" clears it.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, report } = require('./harness');
const { BuffStore } = require('../src/main/buffStore');
const { BuffEngine } = require('../src/main/buffEngine');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

function makeStore() {
  const data = {};
  return {
    data,
    loadJson: (n, f) => (n in data ? JSON.parse(JSON.stringify(data[n])) : f),
    saveJson: (n, v) => { data[n] = JSON.parse(JSON.stringify(v)); },
  };
}

function makeEngine(store = makeStore(), aa = 1.65) {
  const engine = new BuffEngine(new BuffStore(store), store);
  engine.stop();
  engine.setDurationMultiplierFn(() => aa);
  return engine;
}

// A real roster buff, so the rebuild-from-install path is the real one.
function rosterBuff(engine) {
  const e = engine.buffStore.getAll().find((b) => b.kind === 'buff' && b.durationSec >= 600 && !b.isBardSong && !b.infiniteDuration);
  assert.ok(e, 'no roster buff to test with');
  return e;
}

test('a set length is used as-is - no AA / rank scaling', () => {
  const engine = makeEngine();
  const b = rosterBuff(engine);
  assert.notEqual(engine._scaledDuration(b), 3720, 'pick a length the maths would never give');
  engine.setUserDuration(b.name, 3720);
  assert.equal(engine._scaledDuration(engine.buffStore.getByName(b.name)), 3720);
  engine._land(engine.buffStore.getByName(b.name));
  assert.equal(engine.getActiveBuffs().find((x) => x.name === b.name).durationSec, 3720);
});

test('a set length survives a relaunch (the roster is rebuilt from the install every launch)', () => {
  const store = makeStore();
  const engine = makeEngine(store);
  const b = rosterBuff(engine);
  engine.setUserDuration(b.name, 3720);
  const again = new BuffStore(store);
  assert.equal(again.getByName(b.name).userDurationSec, 3720);
});

test('setting it moves the running timer, keeping the time already elapsed', () => {
  const engine = makeEngine();
  const b = rosterBuff(engine);
  engine._land(engine.buffStore.getByName(b.name));
  const active = engine.activeBuffs.get(b.name.toLowerCase());
  // Pretend it landed 100s ago.
  active.expiresAt -= 100000;
  const landedAt = active.expiresAt - active.durationSec * 1000;
  engine.setUserDuration(b.name, 3720);
  assert.equal(active.durationSec, 3720);
  assert.equal(active.expiresAt, landedAt + 3720 * 1000);
});

test('"Automatic" clears it back to the app\'s own length', () => {
  const engine = makeEngine();
  const b = rosterBuff(engine);
  const auto = engine._scaledDuration(b);
  engine.setUserDuration(b.name, 3720);
  engine.setUserDuration(b.name, null);
  assert.equal(engine.buffStore.getByName(b.name).userDurationSec, undefined);
  assert.equal(engine._scaledDuration(engine.buffStore.getByName(b.name)), auto);
});

test('a length on a permanent buff makes it count down', () => {
  const engine = makeEngine();
  const p = engine.buffStore.getAll().find((x) => x.infiniteDuration && x.kind === 'buff');
  assert.ok(p, 'no permanent roster buff');
  engine.setUserDuration(p.name, 1800);
  engine._land(engine.buffStore.getByName(p.name));
  const a = engine.getActiveBuffs().find((x) => x.name === p.name);
  assert.equal(a.durationSec, 1800);
  assert.ok(!a.infinite);
});

test('every buff landing on you is remembered for the list, newest first', () => {
  const engine = makeEngine();
  const all = engine.buffStore.getAll().filter((b) => b.kind === 'buff' && b.durationSec > 0 && !b.infiniteDuration);
  engine._land(all[0]);
  engine.landedOnYou.get(all[0].name.toLowerCase()).at -= 5000;
  engine._land(all[1]);
  assert.deepEqual(engine.getLandedOnYou().map((l) => l.name), [all[1].name, all[0].name]);
});

test('Always show: pinned on the buff, survives a relaunch, carried on its active timer', () => {
  const store = makeStore();
  const engine = makeEngine(store);
  const b = rosterBuff(engine);
  engine.setAlwaysShow(b.name, true);
  assert.equal(new BuffStore(store).getByName(b.name).alwaysShow, true);
  engine._land(engine.buffStore.getByName(b.name));
  assert.equal(engine.getActiveBuffs().find((x) => x.name === b.name).alwaysShow, true);
  engine.setAlwaysShow(b.name, false);
  assert.equal(engine.getActiveBuffs().find((x) => x.name === b.name).alwaysShow, false);
});

// overlay.js needs a DOM, so lift the cutoff filter out of the source and run it.
function cutoffFilterFrom(src, cfgName) {
  const start = src.indexOf(`if (${cfgName}.maxDurationFilterSec > 0) {`);
  assert.ok(start > 0, 'cutoff filter not found');
  const indent = src.slice(src.lastIndexOf('\n', start) + 1, start);
  const end = src.indexOf('\n' + indent + '}', start);
  // eslint-disable-next-line no-new-func
  return new Function(cfgName, 'filtered', src.slice(src.indexOf('{', start) + 1, end) + '\n return filtered;');
}
for (const [file, cfgName] of [
  [['src', 'renderer', 'overlay', 'overlay.js'], 'currentConfig'],
  [['src', 'renderer', 'main-window', 'main-window.js'], 'widget'],
]) {
  test(`${file[file.length - 1]}: a pinned buff passes the length cutoff, others do not`, () => {
    const run = cutoffFilterFrom(read(...file), cfgName);
    const buffs = [
      { name: 'Celerity', durationSec: 3600, alwaysShow: true },
      { name: 'Aegolism', durationSec: 3000 },
      { name: 'Regrowth', durationSec: 600 },
    ];
    assert.deepEqual(run({ maxDurationFilterSec: 2700 }, buffs).map((x) => x.name), ['Celerity', 'Regrowth']);
  });
}

test('wiring: IPC, preload, Buff Tracker section', () => {
  const main = read('src', 'main', 'main.js');
  assert.match(main, /'buffs:landedOnYou'/);
  assert.match(main, /'buffs:setUserDuration'[\s\S]{0,120}buffEngine\.setUserDuration\(name, seconds\)/);
  const pre = read('src', 'preload', 'preload-main.js');
  assert.match(pre, /getLandedOnYou:.*'buffs:landedOnYou'/);
  assert.match(pre, /setBuffUserDuration:.*'buffs:setUserDuration'/);
  assert.match(pre, /setBuffAlwaysShow:.*'buffs:setAlwaysShow'/);
  assert.match(main, /'buffs:setAlwaysShow'.*buffEngine\.setAlwaysShow\(name, !!on\)/);
  const html = read('src', 'renderer', 'main-window', 'index.html');
  assert.ok(html.includes('id="landed-on-you-search"') && html.includes('id="landed-on-you-list"'));
  assert.match(read('src', 'renderer', 'main-window', 'main-window.js'), /^  initLandedOnYou\(\);$/m);
});

module.exports = () => report('buff-user-duration');
if (require.main === module) report('buff-user-duration').then((n) => process.exit(n ? 1 : 0));
