'use strict';
/**
 * "Always show" on Self Buffs / Ally Buffs: picked buffs skip the "Hide buffs longer than" cutoff
 * (a player asked, 17 Dec - keep a 1-hour haste up without every other 45-60 min buff). They skip
 * ONLY that cutoff: "Don't track here", the Overlay checkbox and the bard-song hide still win.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, report } = require('./harness');
const { WidgetStore, SHAREABLE_FIELDS } = require('../src/main/widgetStore');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

function store() {
  let saved;
  return {
    loadJson: (k, f) => (k === 'widgets' ? saved || f : f),
    saveJson: (k, v) => { if (k === 'widgets') saved = JSON.parse(JSON.stringify(v)); },
  };
}

test('setAlwaysShowBuff adds once (case-insensitive), removes, and survives a reload', () => {
  const s = store();
  const ws = new WidgetStore(s);
  const id = ws.getAll().find((w) => w.buffFilterMode === 'all').id;
  assert.deepEqual(ws.getById(id).alwaysShowBuffNames || [], []);
  ws.setAlwaysShowBuff(id, 'Celerity', true);
  ws.setAlwaysShowBuff(id, 'celerity', true);
  ws.setAlwaysShowBuff(id, 'Regrowth', true);
  assert.deepEqual(ws.getById(id).alwaysShowBuffNames, ['celerity', 'Regrowth']);
  assert.deepEqual(new WidgetStore(s).getById(id).alwaysShowBuffNames, ['celerity', 'Regrowth']);
  ws.setAlwaysShowBuff(id, 'CELERITY', false);
  assert.deepEqual(ws.getById(id).alwaysShowBuffNames, ['Regrowth']);
});

test('the field is shareable and appended at the end (the share-code list is append-only)', () => {
  assert.equal(SHAREABLE_FIELDS[SHAREABLE_FIELDS.length - 1], 'alwaysShowBuffNames');
  assert.equal(SHAREABLE_FIELDS.indexOf('triggerGroups'), SHAREABLE_FIELDS.length - 2);
});

// overlay.js needs a DOM, so - like the other overlay suites - lift the filter's logic from the
// source and run it, rather than executing render().
function durationFilterFrom(src, cfgName) {
  const start = src.indexOf(`if (${cfgName}.maxDurationFilterSec > 0) {`);
  assert.ok(start > 0, 'duration filter block not found');
  const indent = src.slice(src.lastIndexOf('\n', start) + 1, start);
  const end = src.indexOf('\n' + indent + '}', start);
  const body = src.slice(src.indexOf('{', start) + 1, end);
  // eslint-disable-next-line no-new-func
  return new Function(cfgName, 'filtered', `${body}\n return filtered;`);
}

for (const [file, cfgName] of [
  [['src', 'renderer', 'overlay', 'overlay.js'], 'currentConfig'],
  [['src', 'renderer', 'main-window', 'main-window.js'], 'widget'],
]) {
  test(`${file[file.length - 1]}: an always-show buff passes the length cutoff, others do not`, () => {
    const run = durationFilterFrom(read(...file), cfgName);
    const buffs = [
      { name: 'Celerity', durationSec: 3600 },
      { name: 'Aegolism', durationSec: 3000 },
      { name: 'Regrowth', durationSec: 600 },
    ];
    const cfg = { maxDurationFilterSec: 2700, alwaysShowBuffNames: ['celerity'] };
    assert.deepEqual(run(cfg, buffs).map((b) => b.name), ['Celerity', 'Regrowth']);
    assert.deepEqual(run({ maxDurationFilterSec: 2700 }, buffs).map((b) => b.name), ['Regrowth']);
  });
}

test('wiring: IPC, preload, settings row', () => {
  assert.match(read('src', 'main', 'main.js'), /'widget:setAlwaysShowBuff'.*widgetManager\.setAlwaysShowBuff\(id, name, on\)/);
  assert.match(read('src', 'preload', 'preload-main.js'), /setWidgetAlwaysShowBuff:.*'widget:setAlwaysShowBuff'/);
  assert.match(read('src', 'main', 'widgetManager.js'), /^\s*setAlwaysShowBuff,$/m);
  const html = read('src', 'renderer', 'main-window', 'index.html');
  assert.ok(html.includes('id="widget-always-show-select"') && html.includes('id="widget-always-show-list"'));
  assert.match(read('src', 'renderer', 'main-window', 'main-window.js'), /renderAlwaysShow\(widget\);\s*return;/);
});

module.exports = () => report('always-show');
if (require.main === module) report('always-show').then((n) => process.exit(n ? 1 : 0));
