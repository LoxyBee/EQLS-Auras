const path = require('path');
const { BrowserWindow, screen } = require('electron');
const { isVisibleInZone } = require('../shared/zoneVisibility');
const {
  WidgetStore,
  LOADOUT_LABEL_KIND,
  normalizeDisplayMode,
  isTextAura,
  clampInstantSec,
  clampStackTextLines,
  clampSoundCooldownSec,
  clampLockoutAutoHideSec,
  cleanLockoutTriggerWord,
  clampScale,
} = require('./widgetStore');
const { loadJson, saveJson } = require('./store');
const { DEFAULT_PROFILE_ID } = require('./profileStore');
const positionSnap = require('./positionSnap');

const widgetStore = new WidgetStore({ loadJson, saveJson });

// (id) => string - which loadout profile is currently active, so a newly
// created/duplicated/imported widget starts out belonging to whatever
// profile the user is actually on, not always just DEFAULT_PROFILE_ID. Set
// by main.js from profileStore.js - injected rather than required directly
// for the same DI reasoning as buffEngine's setSpellbookCheckFn etc., and
// defaults to DEFAULT_PROFILE_ID so this module still works standalone
// (e.g. a plain Node test script) if never wired up.
let getActiveProfileIdFn = () => DEFAULT_PROFILE_ID;
function setActiveProfileIdFn(fn) {
  getActiveProfileIdFn = fn;
}

// The active profile's NAME, for note 21's label. Separate from the id function above because the
// id is an opaque string nobody wants to read, and the two are wanted in different places.
let getActiveProfileNameFn = () => '';
function setActiveProfileNameFn(fn) {
  getActiveProfileNameFn = fn;
}

const windows = new Map(); // id -> BrowserWindow
// Lock state lives purely in memory, never read from widgetStore at window
// creation time - every widget always starts locked/click-through on
// launch regardless of how it was left last time, same safety behavior the
// single overlay always had.
const runtimeLock = new Map(); // id -> boolean
// How far a widget's window has currently been shifted left of its real
// stored position to reserve icon-label overflow room - see fitToContent's
// comment. Always 0 for anything that isn't an icon-mode widget with a
// label currently reserving overflow margin.
const originXByWidget = new Map(); // id -> number
// The last content size fitToContent was asked for while the aura was UNLOCKED, held back rather
// than applied - resizing the window under the user's cursor mid-drag is the "the move box jumps"
// bug. Applied once, re-centred on the frozen box, when the aura is locked again. { contentWidth,
// contentHeight, originX }.
const pendingFitByWidget = new Map(); // id -> { contentWidth, contentHeight, originX }
// The window size an unlocked aura was last seen at, so the next drag of its edge can be read as
// a relative size change and turned into a `scale` bump (see the 'resized' handler). Seeded on
// unlock, cleared on re-lock.
const resizeRefByWidget = new Map(); // id -> { w, h }
const SCALE_DRAG_PX_PER_UNIT = 500; // px of edge-drag per 1.0 of scale change
// Move HUD (moveHudWindow.js). Snap-to-grid state is shared with action bars via positionSnap.js
// and only ever applies to the one thing being positioned. movedGuard suppresses the extra 'moved'
// our own snap setPosition fires.
const movedGuard = new Set();
// Fired on every move of the aura's window (drag, nudge, Reset). main.js wires this so the move
// HUD's x/y readout keeps up.
let onWidgetMoved = () => {};

// ---- "Move together" (folder link, owner 16 Oct) ------------------------------------------------
// main.js decides, per move session, which auras follow which: fn(movedId) => [other ids] | null.
// Every way an aura moves while being positioned - a live drag, a nudge, a centre - funnels the
// same delta to its followers through shiftWidget, so they keep their layout. A follower with no
// window (switched off on this loadout profile) has its SAVED position shifted the same amount, so
// the layout is still intact when that profile is used.
let groupFollowFn = null;
// id -> [x, y] the window was last seen at. A user drag shows up as 'move' events with no record of
// where it started, so the delta is measured from here. Updated BEFORE every move this module makes
// itself, so its own setPosition calls read as delta 0 and never drag followers along twice.
const lastPosByWidget = new Map();
// Windowless followers during a live drag: the delta is collected here and saved once, on drop.
const pendingHiddenShift = new Map();

function setGroupFollowFn(fn) {
  groupFollowFn = typeof fn === 'function' ? fn : null;
}

// Alt-drag = move just this one aura (owner, 16 Oct), whichever member of the group it is. main.js
// hands in "is Alt held right now" (altKeyWatcher). It is read ONCE, as a drag starts, and holds
// for that whole drag - letting go of Alt halfway must not suddenly yank the rest of the group.
let soloDragFn = null;
const soloDrag = new Map(); // id -> true/false for the drag in progress
function setSoloDragFn(fn) {
  soloDragFn = typeof fn === 'function' ? fn : null;
}
function dragFollowersOf(id) {
  if (!soloDrag.has(id)) soloDrag.set(id, !!(soloDragFn && soloDragFn()));
  return soloDrag.get(id) ? [] : followersOf(id);
}

function followersOf(id) {
  if (!groupFollowFn) return [];
  const list = groupFollowFn(id);
  return Array.isArray(list) ? list.filter((o) => o && o !== id) : [];
}

// Move one aura by (dx, dy) - its window if it has one, else its saved position. persist:false
// (during a live drag) defers the save to the drop.
function shiftWidget(id, dx, dy, { persist = true } = {}) {
  if (!dx && !dy) return;
  const win = windows.get(id);
  if (win && !win.isDestroyed()) {
    const [x, y] = win.getPosition();
    const nx = x + dx;
    const ny = y + dy;
    lastPosByWidget.set(id, [nx, ny]);
    win.setPosition(nx, ny);
    if (persist) {
      const originX = originXByWidget.get(id) || 0;
      widgetStore.savePosition(id, { x: nx + originX, y: ny });
    }
    return;
  }
  if (!persist) {
    const prev = pendingHiddenShift.get(id) || [0, 0];
    pendingHiddenShift.set(id, [prev[0] + dx, prev[1] + dy]);
    return;
  }
  const config = widgetStore.getById(id);
  if (config && config.position) {
    widgetStore.savePosition(id, { x: config.position.x + dx, y: config.position.y + dy });
  }
}

// Save every follower's final spot after a live drag ends.
function persistFollowers(ids) {
  for (const id of ids) {
    const win = windows.get(id);
    if (win && !win.isDestroyed()) {
      const [x, y] = win.getPosition();
      const originX = originXByWidget.get(id) || 0;
      widgetStore.savePosition(id, { x: x + originX, y });
      continue;
    }
    const pending = pendingHiddenShift.get(id);
    if (pending) {
      pendingHiddenShift.delete(id);
      shiftWidget(id, pending[0], pending[1], { persist: true });
    }
  }
}

// How an aura's move box looks during a group move: 'member' (lit with the group), 'dimmed'
// (another member while moving just one aura) or null (normal).
function setGroupHighlight(id, state) {
  const win = windows.get(id);
  if (win && !win.isDestroyed()) win.webContents.send('widget:groupHighlight', state || null);
}
// Runtime-only, never persisted - true when the auto-hide-when-EQ-unfocused
// feature (see foregroundWatcher.js) currently has widgets hidden. Kept
// separate from profile-based visibility (below) so toggling focus never
// touches the widget store, and so EQ regaining focus (or the feature being
// turned off) restores exactly whichever widgets the active profile says
// should be showing - not everything indiscriminately.
let foregroundHidden = false;
// Runtime-only, deliberately never persisted (note 4). A forgotten master-hide surviving a
// restart would look exactly like "all my auras broke overnight", and the cost of NOT persisting
// it is one button press.
let masterHidden = false;
// QOL #10 - a global "mute every aura's alert sounds" toggle for streaming / voice chat. Runtime-
// only for the same reason as masterHidden: a forgotten mute surviving a restart looks exactly
// like the sounds having broken. Silences without hiding - the tiles stay on screen.
let soundsMuted = false;
// Auras the user unlocked ONE AT A TIME, which forces them on screen even when the active
// loadout profile has them switched off (note 31) - you cannot drag something you cannot see.
// Deliberately not populated by "Unlock all auras": that would dump every aura you own onto the
// screen at once, which is the opposite of useful. Runtime-only, cleared by re-locking.
const forceShown = new Set(); // ids

// THE single source of truth for "should this widget's window be on screen".
// Loadout profile membership IS the on/off control - there is deliberately
// no separate global "enabled" switch anymore. That was an explicit user
// decision: two independent concepts (a global enable toggle AND per-profile
// membership) meant two places to look when a widget didn't show up, so they
// asked for one point of contact instead. The old persisted `enabled` field
// was finally removed by the widgets.json v5 -> v6 migration - don't
// reintroduce it as a second gate.
//
// Empty activeProfileIds means HIDDEN EVERYWHERE. This reverses an earlier
// choice (empty used to mean "show on every profile", as a guard against a
// new widget silently being invisible) - the user asked for unticking every
// profile to be the way you switch an aura off, which also gives a single
// profile a working on/off toggle. The original worry doesn't apply in
// practice: every creation path (create / duplicate / import / premade) ticks
// the currently active profile, so an empty list only ever results from the
// user deliberately unticking everything.
// Test bench (dev only - see testBench.js). True only in the separate test copy, whose own data
// folder already IS the blank slate. All this lifts is what assumes the game is running: the
// zone/Raid/Group rule (no zone to be in) and the EQ-unfocused auto-hide (EQ is never focused).
let testBenchMode = false;
function setTestBenchMode(on) {
  testBenchMode = !!on;
  for (const config of widgetStore.getAll()) applyVisibility(config);
}

function isVisibleForActiveProfile(config) {
  // Note 21. An aura that belongs to every profile, present and future - which a list of ids
  // cannot express, because it would have to name profiles that do not exist yet.
  if (config.showOnAllProfiles) return true;
  const ids = config.activeProfileIds || [];
  return ids.includes(getActiveProfileIdFn());
}

function getDefaultPosition() {
  const { workArea } = screen.getPrimaryDisplay();
  return { x: workArea.x + workArea.width - 260, y: workArea.y + 80 };
}

// Rough estimate used only for the very first paint of an icon-mode
// widget, before the renderer has had a chance to measure its own actual
// content and report back via fitToContent() below - avoids a flash of a
// wrongly-sized window on launch. Values mirror overlay.css's
// .buff-list.icon-grid gap and .buff-list padding.
const ICON_GRID_GAP_PX = 6;
const CONTENT_PADDING_PX = 8;

function estimateIconGridWidth(config) {
  const perRow = config.iconsPerRow || 4;
  const iconSize = config.iconSize || 46;
  return Math.round(perRow * iconSize + (perRow - 1) * ICON_GRID_GAP_PX + CONTENT_PADDING_PX);
}

// Zero active buffs/timers means zero measured content height - without a
// floor, an empty widget's window shrinks to whatever its last-saved height
// happened to be (or smaller), which can end up too short to see, click, or
// drag while unlocked. One tile's worth of height (icon size in icon mode,
// row size in list mode) keeps an empty widget a normal, grabbable size.
// Shared between initial window creation and fitToContent's live resizing
// so a widget that's already empty at launch (no content-change event ever
// fires to correct it) gets the floor applied too, not just live resizes.
function minHeightFor(config) {
  // A text aura's one line is as tall as its own size setting, which goes far higher than either
  // of the other two - floor it to that, or a 96px announcement opens in a window too short to
  // show it and looks clipped until something resizes.
  if (config.displayMode === 'text') return config.textAuraSize || 32;
  return (config.displayMode === 'icons' ? config.iconSize : config.rowSize) || 40;
}

// A text aura sizes its window from actually-rendered words (see overlay.js's applyConfig comment
// on why - it draws no icon and no bar, so there's nothing else to size it by). Idle - which is
// most of the time, since the whole point of the type is a brief flash - that's zero rendered
// content, and fitToContent's own floor for that case is 40px: a small square, indistinguishable
// from an icon-mode tile. Reported live as "custom text aura when moving is just icon shaped" -
// the drag box is exactly the window's real bounds (see overlay.css's .drag-overlay), so an
// idle text aura's window really was that shape the whole time, just invisible until unlocked.
// Not sized to the actual configured message (that needs a DOM measurement this process doesn't
// have), just wide enough that "this is a text aura, not an icon" reads at a glance while idle.
const TEXT_AURA_MIN_IDLE_WIDTH_PX = 160;
function minWidthFor(config) {
  return config.displayMode === 'text' ? TEXT_AURA_MIN_IDLE_WIDTH_PX : 0;
}

function createWidgetWindow(config) {
  if (windows.has(config.id)) return windows.get(config.id);

  const pos = config.position || getDefaultPosition();
  const width = config.displayMode === 'icons' ? estimateIconGridWidth(config) : config.listWidth || config.width;
  const height = Math.max(config.height || 0, minHeightFor(config) + CONTENT_PADDING_PX);

  const win = new BrowserWindow({
    width,
    height,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    fullscreenable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload-overlay.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // 'screen-saver' level gives the overlay the best chance of staying above
  // the game window - EQ still needs to run windowed/borderless-windowed,
  // never true exclusive fullscreen, or nothing can draw over it.
  win.setAlwaysOnTop(true, 'screen-saver');
  // Right-clicking the move box is supposed to open settings (see overlay.js's contextmenu
  // handler on #drag-overlay), but that box is `-webkit-app-region: drag` so Windows can drag it -
  // and on a frameless window, Windows treats a drag region's right-click as a title bar's, popping
  // its OWN native system menu (Restore/Move/Size/.../Close) instead of ever letting the page's
  // contextmenu event fire. Reported as "opens a context menu that does nothing useful" - that
  // useless menu is the OS one, not this app's. 'system-context-menu' is Electron's hook for
  // exactly this case; preventDefault() suppresses the native menu and lets the DOM event through.
  win.on('system-context-menu', (event) => {
    event.preventDefault();
  });
  // Every widget starts LOCKED on launch regardless of how it was left last time - the same
  // safety behaviour the single overlay always had - which is what an empty runtimeLock map
  // means. But a window can now also be created ON DEMAND by unlocking an aura the current
  // profile has switched off (note 31), and that one must not immediately re-lock itself: the
  // unlock is already recorded, and overwriting it here made the button appear to do nothing.
  if (!runtimeLock.has(config.id)) runtimeLock.set(config.id, true);
  win.setIgnoreMouseEvents(shouldIgnoreMouse(config), { forward: true });
  win.setOpacity(config.opacity ?? 1);

  win.loadFile(path.join(__dirname, '..', 'renderer', 'overlay', 'index.html'), {
    query: { widgetId: config.id },
  });

  win.once('ready-to-show', () => {
    // Same single decision as everywhere else - a window created while an
    // unlock is active must appear immediately, not wait for the next focus
    // change.
    const current = widgetStore.getById(config.id);
    if (current && shouldBeOnScreen(current)) win.showInactive();
  });

  lastPosByWidget.set(config.id, [pos.x, pos.y]);
  // "Move together": a live drag of an unlocked aura drags its followers by the same amount as it
  // goes. Only real user drags count - every move this module makes updates lastPosByWidget first,
  // so its own moves measure as delta 0 here.
  win.on('move', () => {
    const [x, y] = win.getPosition();
    const prev = lastPosByWidget.get(config.id);
    lastPosByWidget.set(config.id, [x, y]);
    if (movedGuard.has(config.id) || !prev || !isUnlocked(config.id)) return;
    const dx = x - prev[0];
    const dy = y - prev[1];
    if (!dx && !dy) return;
    for (const other of dragFollowersOf(config.id)) shiftWidget(other, dx, dy, { persist: false });
  });

  win.on('moved', () => {
    if (movedGuard.has(config.id)) return; // re-fired by our own snap setPosition just below
    const [x, y] = win.getPosition();
    let sx = x;
    let sy = y;
    // Snap the drop onto the grid, but only for the aura being positioned through the HUD - a
    // bulk "Unlock all" drag is left exactly where it lands.
    if (positionSnap.active(config.id) && (positionSnap.snap(x) !== x || positionSnap.snap(y) !== y)) {
      sx = positionSnap.snap(x);
      sy = positionSnap.snap(y);
      movedGuard.add(config.id);
      lastPosByWidget.set(config.id, [sx, sy]);
      win.setPosition(sx, sy);
      movedGuard.delete(config.id);
    }
    // Followers take the snap correction too, then everyone's final spot is saved.
    const followers = dragFollowersOf(config.id);
    soloDrag.delete(config.id); // the drag is over - the next one reads Alt afresh
    if (followers.length) {
      for (const other of followers) shiftWidget(other, sx - x, sy - y, { persist: false });
      persistFollowers(followers);
    }
    // The stored position is the grid's own intended screen position, not necessarily the
    // window's raw x - see fitToContent's originX handling. Whatever origin offset is currently
    // applied has to be added back so a real user drag (which always reports the window's true x)
    // still saves the same canonical anchor fitToContent already knows how to restore.
    const originX = originXByWidget.get(config.id) || 0;
    widgetStore.savePosition(config.id, { x: sx + originX, y: sy });
    onWidgetMoved(config.id, getWidgetBounds(config.id));
  });

  win.on('resized', () => {
    const [width, height] = win.getSize();
    // While unlocked, dragging the window's edge is the "scale the whole aura" gesture (owner,
    // 6 Sep) - not a way to set a literal window size, which fitToContent overrides on re-lock
    // anyway. Read it as a relative change from the last seen size and bump `scale` by that
    // factor; the box then springs back to fit the resized content when you re-lock.
    if (isUnlocked(config.id)) {
      const ref = resizeRefByWidget.get(config.id) || { w: width, h: height };
      // A FIXED pixel-to-scale rate, not a ratio: a one-row travel guide box is ~36px tall, and a
      // height ratio there turns a 30px drag into "scale x1.8". SCALE_DRAG_PX_PER_UNIT px of drag
      // (on the taller of the two axes' change) moves scale by 1.0, whatever the box size.
      const dPx = Math.abs(width - ref.w) > Math.abs(height - ref.h) ? width - ref.w : height - ref.h;
      const delta = dPx / SCALE_DRAG_PX_PER_UNIT;
      if (Number.isFinite(delta) && Math.abs(delta) >= 0.02) {
        const cur = widgetStore.getById(config.id);
        const next = clampScale((cur && cur.scale ? cur.scale : 1) + delta);
        widgetStore.update(config.id, { scale: next });
        pushConfigChanged(config.id);
      }
      resizeRefByWidget.set(config.id, { w: width, h: height });
      return;
    }
    widgetStore.saveSize(config.id, { width, height });
  });

  win.on('closed', () => {
    windows.delete(config.id);
    runtimeLock.delete(config.id);
    originXByWidget.delete(config.id);
    resizeRefByWidget.delete(config.id);
    lastPosByWidget.delete(config.id);
    soloDrag.delete(config.id);
  });

  windows.set(config.id, win);
  return win;
}

function initWidgets() {
  for (const config of widgetStore.getAll()) {
    if (isVisibleForActiveProfile(config)) createWidgetWindow(config);
  }
}

function createCustomWidget(name, options) {
  const config = widgetStore.create(name, { ...options, activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

function addCustomTimer(id, timer) {
  const config = widgetStore.addCustomTimer(id, timer);
  pushConfigChanged(id);
  return config;
}

function setTriggerDurationSec(id, seconds) {
  const config = widgetStore.setTriggerDurationSec(id, seconds);
  pushConfigChanged(id);
  return config;
}

function setTriggerCombineMode(id, mode) {
  const config = widgetStore.setTriggerCombineMode(id, mode);
  pushConfigChanged(id);
  return config;
}

function setAndWindowSec(id, seconds) {
  const config = widgetStore.setAndWindowSec(id, seconds);
  pushConfigChanged(id);
  return config;
}

function setReverseDetection(id, enabled) {
  const config = widgetStore.setReverseDetection(id, enabled);
  pushConfigChanged(id);
  return config;
}

function setDynamicChatTimer(id, enabled) {
  const config = widgetStore.setDynamicChatTimer(id, enabled);
  pushConfigChanged(id);
  return config;
}

// The whole-aura size multiplier - a slider in settings, or the drag-to-scale gesture on the
// unlocked box (see the 'resized' handler). Re-fits the box on the next render.
function setScale(id, scale) {
  const config = widgetStore.update(id, { scale: clampScale(scale) });
  pushConfigChanged(id);
  return config;
}

function updateCustomTimer(id, timerId, timer) {
  const config = widgetStore.updateCustomTimer(id, timerId, timer);
  pushConfigChanged(id);
  return config;
}

// Per-profile trigger on/off - see widgetStore.setCustomTimerOff.
function setCustomTimerOff(id, timerId, profileId, off) {
  const config = widgetStore.setCustomTimerOff(id, timerId, profileId, off);
  pushConfigChanged(id);
  return config;
}

// Trigger groups - see widgetStore.setCustomTimerGroup / addTriggerGroup.
function setCustomTimerGroup(id, timerId, group) {
  const config = widgetStore.setCustomTimerGroup(id, timerId, group);
  pushConfigChanged(id);
  return config;
}

function addTriggerGroup(id, group) {
  const config = widgetStore.addTriggerGroup(id, group);
  pushConfigChanged(id);
  return config;
}

function removeCustomTimer(id, timerId) {
  const config = widgetStore.removeCustomTimer(id, timerId);
  pushConfigChanged(id);
  return config;
}

function excludeBuff(id, name) {
  const config = widgetStore.excludeBuff(id, name);
  pushConfigChanged(id);
  return config;
}

function unexcludeBuff(id, name) {
  const config = widgetStore.unexcludeBuff(id, name);
  pushConfigChanged(id);
  return config;
}

function setAlwaysShowBuff(id, name, on) {
  const config = widgetStore.setAlwaysShowBuff(id, name, !!on);
  pushConfigChanged(id);
  return config;
}

function createAllyBuffsWidget(name) {
  const config = widgetStore.createAllyBuffs(name, { activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

function createRaidNamedWidget(name) {
  const config = widgetStore.createRaidNamed(name, { activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

function createBardSongsWidget(name) {
  const config = widgetStore.createBardSongs(name, { activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

// feat/module-system - an aura bound to a custom module.
function createModuleAuraWidget(name, moduleId) {
  const config = widgetStore.createModuleAura(name, { moduleId, activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

function createTextAuraWidget(name, preset) {
  const config = widgetStore.createTextAura(name, { preset, activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

function createCooldownTimerWidget(name, spellName, cooldownSec, iconId, buffDurationSec) {
  const config = widgetStore.createCooldownTimer(name, {
    spellName,
    cooldownSec,
    buffDurationSec,
    iconId,
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createBuffTimerWidget(name, spellName, source) {
  const config = widgetStore.createBuffTimer(name, {
    spellName,
    source,
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createDebuffWidget(name) {
  const config = widgetStore.createDebuff(name, { activeProfileIds: [getActiveProfileIdFn()] });
  createWidgetWindow(config);
  return config;
}

function peekShareCode(code) {
  return widgetStore.peekCode(code);
}

function createTravelGuideWidget(name, destination) {
  const config = widgetStore.createTravelGuide(name, {
    destination,
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function setTravelDestination(id, destination) {
  const config = widgetStore.update(id, {
    travelDestination: typeof destination === 'string' ? destination : '',
  });
  pushConfigChanged(id);
  return config;
}

function setTravelIncludeSuccor(id, include) {
  const config = widgetStore.update(id, { travelIncludeSuccor: include === true });
  pushConfigChanged(id);
  return config;
}

function createDamageMeterWidget(name, mineOnly) {
  const config = widgetStore.createDamageMeter(name, {
    mineOnly,
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createLockoutBoardWidget(name) {
  const config = widgetStore.createLockoutBoard(name, {
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createFirstAggroWidget(name) {
  const config = widgetStore.createFirstAggroBoard(name, {
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createLohHtCooldownWidget(name) {
  const config = widgetStore.createLohHtCooldownAura(name, {
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createStanceWidget(name) {
  const config = widgetStore.createStanceAura(name, {
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function createZoneTimerWidget(name) {
  const config = widgetStore.createZoneTimerAura(name, {
    activeProfileIds: [getActiveProfileIdFn()],
  });
  createWidgetWindow(config);
  return config;
}

function exportWidget(id) {
  return widgetStore.exportCode(id);
}

function peekWidgetCode(code) {
  return widgetStore.peekCode(code);
}

function importWidget(code) {
  // A genuine cross-person import - the payload's own profile membership
  // (if it even had any, which SHAREABLE_FIELDS excludes) would be someone
  // else's local UUIDs that don't exist in this install, so this always
  // starts the imported widget on whichever profile is currently active
  // here, same as a brand new widget.
  const config = widgetStore.importCode(code, { activeProfileIds: [getActiveProfileIdFn()] });
  if (!config) return null;
  createWidgetWindow(config);
  return config;
}

// Reuses the export/import code path rather than reimplementing "copy
// every shareable field" - a duplicate is just an import of a widget's own
// freshly-exported code. Refused for Self Buffs the same way importCode
// already refuses a Self-Buffs-exported code (it's a fixed singleton, see
// its own comment) - the UI hides the Duplicate button there too, this is
// just the backend's own guard against it being called some other way.
// Offset slightly from the source position (not left exactly overlapping
// it, which would make the new one invisible/indistinguishable until
// dragged) and named "<name> (copy)" so two widgets never share both a
// name and a position at once.
function duplicateWidget(id) {
  const source = widgetStore.getById(id);
  if (!source || source.kind === 'self-buffs-builtin') return null;
  const code = widgetStore.exportCode(id);
  if (!code) return null;
  const imported = widgetStore.importCode(code);
  if (!imported) return null;
  // Unlike a genuine cross-person import (see importWidget below), this is
  // the SAME install/user - the source widget's own profile membership is
  // real, meaningful data here (unlike a stranger's profile UUIDs, which
  // wouldn't even exist locally), so the copy should start out matching it
  // rather than defaulting to just whatever's currently active.
  widgetStore.update(imported.id, { name: `${source.name} (copy)`, activeProfileIds: [...source.activeProfileIds] });
  if (source.position) {
    widgetStore.savePosition(imported.id, { x: source.position.x + 24, y: source.position.y + 24 });
  }
  const config = widgetStore.getById(imported.id);
  createWidgetWindow(config);
  return config;
}

function applyCodeToSelfBuffs(code) {
  const config = widgetStore.applyCodeToSelfBuffs(code);
  if (config) pushConfigChanged('self-buffs');
  return config;
}

function deleteWidget(id) {
  const widget = widgetStore.getById(id);
  if (!widget || widget.deletable === false) return false;
  const win = windows.get(id);
  if (win) win.close();
  return widgetStore.remove(id);
}

// A renderer crash (main.js's render-process-gone handler) kills the aura's content but does NOT
// close the BrowserWindow itself - Electron leaves the shell sitting there blank forever, and
// createWidgetWindow's own `if (windows.has(config.id)) return` guard means nothing would ever
// touch it again short of restarting the whole app. That is exactly the "aura disappearing
// mid-play" symptom reported live 14 Sep - confirmed from the debug log as real native crashes
// (STATUS_ACCESS_VIOLATION / STATUS_BREAKPOINT exit codes) concentrated on the three
// frequently-resized standalone list auras (Damage parser, Zone timer, Travel guide), not a JS
// exception anywhere in this app's own code. Tears the dead shell down and rebuilds it exactly as
// if the aura had just been unlocked, so it comes back on its own instead of staying blank.
function recreateCrashedWindow(id) {
  const win = windows.get(id);
  if (win && !win.isDestroyed()) win.destroy();
  windows.delete(id);
  const config = widgetStore.getById(id);
  if (config && isVisibleForActiveProfile(config)) createWidgetWindow(config);
}

function reorderWidgets(orderedIds) {
  return widgetStore.reorderWidgets(orderedIds);
}

// Sidebar folders - organisation of the Overlay Auras list only; nothing here touches an overlay
// window. Thin pass-throughs to widgetStore.
function getFolders() { return widgetStore.getFolders(); }
function createFolder(name) { return widgetStore.createFolder(name); }
function renameFolder(id, name) { return widgetStore.renameFolder(id, name); }
function deleteFolder(id) { return widgetStore.deleteFolder(id); }
function setFolderCollapsed(id, collapsed) { return widgetStore.setFolderCollapsed(id, collapsed); }
function setFolderLinked(id, linked) { return widgetStore.setFolderLinked(id, linked); }

// The folder's on/off dot (owner, 16 Oct). Switches every aura in the folder on or off for ONE
// profile by setting each aura's own profile membership - the aura dots stay the only real on/off
// (gotcha: one visibility switch). Off remembers which were on; on restores exactly that mix, or
// everything if there is nothing remembered (or none of the remembered auras are still in it).
function isOnForProfile(config, profileId) {
  return !!config.showOnAllProfiles || (config.activeProfileIds || []).includes(profileId);
}

function setOnForProfile(config, profileId, on, allProfileIds) {
  if (isOnForProfile(config, profileId) === on) return;
  if (config.showOnAllProfiles) {
    // "Every profile" can't leave one out - spell it out as every profile but this one.
    widgetStore.update(config.id, { showOnAllProfiles: false });
    setActiveProfileIds(config.id, allProfileIds.filter((p) => p !== profileId));
    return;
  }
  const ids = new Set(config.activeProfileIds || []);
  if (on) ids.add(profileId);
  else ids.delete(profileId);
  setActiveProfileIds(config.id, [...ids]);
}

function toggleFolderOnProfile(folderId, profileId, allProfileIds = []) {
  if (!folderId || !profileId) return null;
  const members = widgetStore.getAll().filter((c) => c.folderId === folderId);
  if (!members.length) return null;
  const onIds = members.filter((c) => isOnForProfile(c, profileId)).map((c) => c.id);
  if (onIds.length) {
    widgetStore.setFolderRestoreOn(folderId, profileId, onIds);
    for (const c of members) setOnForProfile(c, profileId, false, allProfileIds);
    return 'off';
  }
  const saved = widgetStore.getFolderRestoreOn(folderId, profileId);
  const memberIds = new Set(members.map((c) => c.id));
  const want = saved && saved.some((id) => memberIds.has(id)) ? new Set(saved) : memberIds;
  for (const c of members) if (want.has(c.id)) setOnForProfile(c, profileId, true, allProfileIds);
  widgetStore.setFolderRestoreOn(folderId, profileId, null);
  return 'on';
}
function getLinkedGroup(widgetId) { return widgetStore.getLinkedGroup(widgetId); }
function reorderFolders(orderedIds) { return widgetStore.reorderFolders(orderedIds); }
function setWidgetFolder(id, folderId) { return widgetStore.setWidgetFolder(id, folderId); }

function resetWidgetToDefault(id) {
  const ok = widgetStore.resetToDefault(id);
  // The running overlay window (if any) has a stale config in its own renderer memory until told
  // otherwise - same as every other setter here, just one call resetting many fields at once
  // instead of one call per field.
  if (ok) pushConfigChanged(id);
  return widgetStore.getById(id);
}

function pushConfigChanged(id) {
  const win = windows.get(id);
  const config = widgetStore.getById(id);
  if (win && config) win.webContents.send('widget:configChanged', withActiveProfile(config));
}

// The active profile's name travels WITH the config rather than on a channel of its own.
//
// It is computed, never stored - putting it in widgets.json would mean every aura carrying a
// stale copy of a name that can be renamed or deleted underneath it. The overlay only ever needs
// it to draw, and the config is already pushed on every change that could matter.
function withActiveProfile(config) {
  return { ...config, activeProfileName: getActiveProfileNameFn() };
}

// Both modes size their window's HEIGHT to exactly what their content
// actually needs right now (however many rows/icons are currently
// visible) - the renderer measures its own real layout (see the
// ResizeObserver in overlay.js) and reports it here, rather than this
// module trying to re-derive it from config and live buff counts, which
// it has no direct access to. WIDTH is mode-specific: icon mode's width is
// also content-driven (icons-per-row x icon size, since that's an
// explicit setting, not something to drag); list mode's width instead
// comes from the "List width" setting - the renderer sets its content to
// exactly that width before measuring, so what's reported back for width
// in list mode is just that same value confirmed, not something new.
const WINDOW_CONTENT_PADDING_PX = 8;

// originX: how far the renderer's actual content (the icon grid) currently
// sits inset from content-wrap's own left edge - always 0 except an icon-
// mode widget currently reserving overflow room on both sides for a label
// (see overlay.js's applyConfig). Widening the window to fit that reserved
// margin would, on its own, shift the grid right on screen (a BrowserWindow
// only ever grows from its top-left corner) - compensated for here by
// shifting the window's x left by the same amount, so the grid's on-screen
// position stays fixed regardless of how much margin is currently reserved.
function fitToContent(id, contentWidth, contentHeight, originX = 0) {
  const config = widgetStore.getById(id);
  const win = windows.get(id);
  if (!config || !win) return;

  // Freeze the window's size while the aura is unlocked for moving. Content comes and goes as
  // buffs land and expire, and every resize shifts the blue drag box out from under the cursor
  // mid-drag. Remember the latest request; applyPendingFit re-applies it, re-centred, on re-lock.
  if (isUnlocked(id)) {
    pendingFitByWidget.set(id, { contentWidth, contentHeight, originX });
    return;
  }

  const minHeight = minHeightFor(config);
  const width = Math.max(40, minWidthFor(config), Math.round(contentWidth) + WINDOW_CONTENT_PADDING_PX);
  const height = Math.max(minHeight + WINDOW_CONTENT_PADDING_PX, Math.round(contentHeight) + WINDOW_CONTENT_PADDING_PX);
  const [currentWidth, currentHeight] = win.getSize();
  const [currentX, currentY] = win.getPosition();

  const roundedOriginX = Math.round(originX || 0);
  const previousOriginX = originXByWidget.get(id) || 0;
  // The canonical anchor is the grid's real intended screen position -
  // whatever's actually stored, or (for a widget that's never been
  // explicitly repositioned yet, so config.position is still null - see
  // createWidgetWindow's own fallback) derived from the window's current
  // position with whatever origin offset was already applied removed.
  const anchorX = config.position ? config.position.x : currentX + previousOriginX;
  const targetX = anchorX - roundedOriginX;

  // Grow/shrink DOWNWARD from the box's top edge - the top stays exactly where the user put it and
  // new rows appear below (owner, 7 Sep: "new rows should grow down by default without adjusting
  // the position of the aura"). Content is top-aligned in the window (#content-wrap has no
  // justify-content), so the first row never moves. Centre-anchoring was tried (31 Aug - 7 Sep)
  // and pushed a top-of-screen aura off the top edge as it filled.
  let targetY = currentY;
  // Safety: if a very tall fill would run off the BOTTOM of this display, slide up just enough to
  // fit - but never above the work-area top, so it can't disappear upward.
  const wa = screen.getDisplayMatching({ x: currentX, y: currentY, width, height }).workArea;
  if (targetY + height > wa.y + wa.height) {
    targetY = Math.max(wa.y, wa.y + wa.height - height);
  }

  const sizeChanged = width !== currentWidth || height !== currentHeight;
  const xChanged = targetX !== currentX;
  const yChanged = targetY !== currentY;
  if (!sizeChanged && !xChanged && !yChanged) return;

  // Set before setBounds, not after - the 'moved' handler (see
  // createWidgetWindow) reads this map to convert the window's raw
  // post-move x back into the canonical anchor, and needs the NEW offset
  // to do that correctly for the move this call itself triggers.
  originXByWidget.set(id, roundedOriginX);
  win.setBounds({ x: targetX, y: targetY, width, height });
  widgetStore.update(id, { width, height });
  // Persist the recentred anchor so a restart (which places at config.position, then fits) does
  // not creep, and a later drag starts from the right place.
  if (yChanged) widgetStore.savePosition(id, { x: (config.position ? config.position.x : targetX + roundedOriginX), y: targetY });
}

// Apply the content size that came in while the aura was unlocked (fitToContent held it back), now
// that it is locked again. The box's TOP-LEFT stays where the user left it and content grows down
// from there - same rule as fitToContent (owner, 7 Sep). Also rewrites the stored anchor so later
// (locked) fitToContent calls grow from this new position rather than snapping back.
function applyPendingFit(id) {
  const pending = pendingFitByWidget.get(id);
  pendingFitByWidget.delete(id);
  if (!pending) return;
  const config = widgetStore.getById(id);
  const win = windows.get(id);
  if (!config || !win) return;

  const minHeight = minHeightFor(config);
  const width = Math.max(40, minWidthFor(config), Math.round(pending.contentWidth) + WINDOW_CONTENT_PADDING_PX);
  const height = Math.max(minHeight + WINDOW_CONTENT_PADDING_PX, Math.round(pending.contentHeight) + WINDOW_CONTENT_PADDING_PX);
  const [currentWidth, currentHeight] = win.getSize();
  const [currentX, currentY] = win.getPosition();
  if (width === currentWidth && height === currentHeight) return;

  // Keep the top-left where the user left the box during the move; grow down. X still tracks the
  // centre (horizontal growth from a label a bit wider/narrower shouldn't shift the box sideways).
  const centreX = currentX + currentWidth / 2;
  const targetX = Math.round(centreX - width / 2);
  let targetY = currentY;
  const wa = screen.getDisplayMatching({ x: currentX, y: currentY, width, height }).workArea;
  if (targetY + height > wa.y + wa.height) targetY = Math.max(wa.y, wa.y + wa.height - height);

  const roundedOriginX = Math.round(pending.originX || 0);
  originXByWidget.set(id, roundedOriginX);
  win.setBounds({ x: targetX, y: targetY, width, height });
  // The canonical anchor is the left edge with the origin offset folded back in - the same shape
  // config.position carries and fitToContent reads.
  widgetStore.update(id, { width, height });
  widgetStore.savePosition(id, { x: targetX + roundedOriginX, y: targetY });
}

// Brings one widget's window in line with what isVisibleForActiveProfile
// currently says - creating the window on demand the first time a widget
// becomes visible (a widget that's never been visible this session has no
// window yet, since initWidgets only builds the ones it needs). Safe to call
// repeatedly; showing an already-shown window is a no-op.
// Single decision for "should this aura's window be on screen", in priority
// order: it must belong to the active profile at all; an unlocked aura (one
// being repositioned) then beats auto-hide, since you can't drag what you
// can't see; otherwise auto-hide decides.
// TWO DIFFERENT KINDS OF RULE live in this function, and confusing them is how it goes wrong.
//
//   ON/OFF - is this aura running at all? Loadout profile membership is the only one, and it is
//   deliberately the app's single on/off switch (see isVisibleForActiveProfile above).
//
//   SCREEN-CLEARING - is a running aura visible right now? The master hide toggle (note 4) and
//   auto-hide-while-EverQuest-is-unfocused. Both are temporary, neither touches saved data.
//
// Unlocking overrides screen-clearing rules, because you cannot drag something you cannot see.
//
// The order below IS the behaviour. Each clause has a reason it sits where it does.
// Note 21. The global switch, off until someone turns it on. Held here rather than on the widget
// because it is app-wide config, which is what the owner asked for - the label is a permanent option,
// not something you build and then have to remember you built.
let loadoutLabelEnabled = false;
function setLoadoutLabelEnabledState(enabled) {
  loadoutLabelEnabled = !!enabled;
}

// Note 38. Where the player is, or null when the app has not been told yet - which is the normal
// state until the first zone change after launch. See visibleInZones in widgetStore for why null
// has to mean "show everything" rather than "hide everything".
let currentZone = null;
// When the app last learned it - for the Zone Timer aura's "time in this zone" readout. Set to
// the instant the app noticed, not backdated to the log line's own timestamp: this app never
// replays history (same reasoning as currentlyMemorized/zone tracking elsewhere), so a restart
// mid-zone starts the clock over rather than guessing how long she'd really been there.
let zoneEnteredAt = null;
function setCurrentZone(zone) {
  const next = zone || null;
  if (next === currentZone) return false;
  currentZone = next;
  zoneEnteredAt = Date.now();
  return true;
}
function getCurrentZone() {
  return currentZone;
}
function getZoneEnteredAt() {
  return zoneEnteredAt;
}

// Whether this aura is allowed in the zone the player is in. The rule itself lives in
// shared/zoneVisibility so a test can call it rather than a copy of it - see that file. Exported
// so the settings window can say WHY an aura is not on screen, because an aura missing for an
// unexplained reason is the failure this project keeps having and a zone rule is a new way to
// have it.
function isVisibleInCurrentZone(config) {
  if (testBenchMode) return true; // test bench: no zone to be in - see testBenchMode
  return isVisibleInZone(config.visibleInZones, currentZone, {
    visibleInRaid: config.visibleInRaid,
    visibleInGroup: config.visibleInGroup,
  });
}

function shouldBeOnScreen(config) {
  // Note 21. Switched off means off, whatever anything else says. It only ever returns FALSE here
  // and then falls through, so the label still obeys master hide and the focus auto-hide like
  // every other aura - restating those rules here would be two copies to keep in step.
  if (config.kind === LOADOUT_LABEL_KIND && !loadoutLabelEnabled) return false;

  // Note 31: unlocking one aura BY HAND puts it on screen even when the current profile has it
  // switched off, and re-locking hands it straight back to the normal rules. forceShown rather
  // than isUnlocked, so "Unlock all auras" does not drag every switched-off aura onto the screen
  // with it.
  if (!isVisibleForActiveProfile(config) && !forceShown.has(config.id) && !previewShown.has(config.id)) return false;

  // Note 38, beside the profile check because it is the same kind of rule - this aura does not
  // belong here right now - and honouring the same manual override, so unlocking an aura to move
  // it still works in the wrong zone. "Show example content" gets the same pass - you are
  // arranging the screen, the same reason unlock does.
  if (!isVisibleInCurrentZone(config) && !forceShown.has(config.id) && !previewShown.has(config.id)) return false;

  // Note 4: master hide beats unlock, deliberately, and this is the one clause that had to be
  // decided rather than inherited. It exists to clear the screen while doing other UI work, so
  // "Hide all auras" appearing to do nothing because something happened to be unlocked is
  // exactly the failure that would make the button useless.
  if (masterHidden) return false;

  if (isUnlocked(config.id) || previewShown.has(config.id)) return true;
  if (testBenchMode) return true; // test bench: the game is not running, so no auto-hide
  return !foregroundHidden;
}

// Whether an aura should be MAKING SOUND, which is a different question from whether it should
// be drawn.
//
// Hiding a window does NOT silence it. A hidden overlay keeps receiving the engine broadcasts
// and keeps running render(), which is exactly where the alert sounds fire.
//
// The rule follows shouldBeOnScreen's two kinds of rule. Profile membership AND the zone/Raid/
// Group content filter are both real ON/OFF switches, so an aura the current loadout has
// switched off, or that doesn't apply to the content you're currently in, is off, full stop -
// silent as well as invisible (reported live 15 Sep: a "Raid" aura kept alerting by sound in an
// unrelated dungeon even though it was correctly hidden on screen). The SCREEN-CLEARING overrides
// (master hide, auto-hide while EverQuest is unfocused) are a different kind of thing and
// deliberately do NOT silence anything: hearing that a buff is about to drop while you are
// tabbed out is most of the reason to have a sound at all.
function shouldBeAudible(config) {
  if (soundsMuted) return false;
  return isVisibleForActiveProfile(config) && isVisibleInCurrentZone(config);
}

function pushAudible(config) {
  const win = windows.get(config.id);
  if (win && !win.isDestroyed()) win.webContents.send('widget:audibleChanged', shouldBeAudible(config));
}

function applyVisibility(config) {
  let win = windows.get(config.id);
  if (shouldBeOnScreen(config)) {
    if (!win) {
      createWidgetWindow(config); // its ready-to-show handler does the showing
      return;
    }
    win.showInactive();
  } else if (win) {
    win.hide();
  }
  // After the show/hide, and on every path that has a window: a profile switch or a zone/Raid/
  // Group content-filter change are what can change this, and both come through here for every
  // widget (applyProfileVisibility / applyZoneChange / setVisibleIn{Zones,Raid,Group} above).
  pushAudible(config);
}

// Called by main.js whenever the ACTIVE loadout profile changes - profile
// membership is what decides visibility now (see isVisibleForActiveProfile),
// so a switch has to re-evaluate every widget, not just the ones the user
// touched.
function applyProfileVisibility() {
  for (const config of widgetStore.getAll()) {
    applyVisibility(config);
    // Pushed as well as shown/hidden, because note 21's label has to change what it SAYS on a
    // profile switch, not just whether it is on screen. Visibility alone would leave it reading
    // the old profile's name until something unrelated happened to refresh it.
    pushConfigChanged(config.id);
  }
}

// Called by main.js on every game-focus change, only while the auto-hide
// setting is on (see main.js's foregroundWatcher wiring) - hides/shows every
// widget the active profile says should be showing. A widget hidden by
// profile membership was already hidden and stays that way regardless of
// focus.
function setForegroundHidden(hidden) {
  if (hidden === foregroundHidden) return;
  foregroundHidden = hidden;
  // One decision function (shouldBeOnScreen) rather than repeating the
  // override rules here - an unlocked or force-shown aura must survive
  // auto-hide, and that logic should live in exactly one place.
  for (const config of widgetStore.getAll()) applyVisibility(config);
}

// An UNLOCKED aura is always on screen, whatever auto-hide currently says.
// Unlocking is how you reposition or resize one, and you can only do that to
// something you can see - with auto-hide on, clicking into this app to unlock
// an aura is itself what makes EQ lose focus, so the aura being adjusted was
// the one thing guaranteed to vanish. Re-locking hands it straight back to
// the normal rules.
//
// The force option is what separates unlocking ONE aura from "Unlock all auras" (note 31).
// Unlocking one by hand forces it on screen even if the active profile has it switched off;
// unlocking everything does not, or every aura you own appears at once.
function shouldIgnoreMouse(config) {
  return isLocked(config.id);
}

function setLocked(id, locked, { force = true } = {}) {
  runtimeLock.set(id, locked);
  if (locked || !force) forceShown.delete(id);
  else forceShown.add(id);
  const config = widgetStore.update(id, { locked });

  // Visibility FIRST, and unconditionally. An aura switched off for the current profile has no
  // window at all, so unlocking it has to be able to create one - the previous version only
  // re-evaluated visibility when a window already existed, which meant unlocking an off-profile
  // aura did nothing whatsoever and read as a broken button.
  if (config) applyVisibility(config);

  // Re-read: applyVisibility may have just created this window. A brand-new one does not need
  // the message anyway - overlay.js asks for the lock state itself as it boots - but it does
  // need the click-through flag, which is main-process state.
  const win = windows.get(id);
  if (win && config) {
    win.setIgnoreMouseEvents(shouldIgnoreMouse(config), { forward: true });
    win.webContents.send('widget:lockChanged', locked);
  }
  // Re-locking: apply whatever size the content settled on while it was frozen, re-centred on the
  // box the user just positioned (see applyPendingFit). Unlocking: nothing to do - fitToContent
  // starts holding sizes back from here on.
  if (locked) {
    applyPendingFit(id);
    resizeRefByWidget.delete(id);
  } else {
    pendingFitByWidget.delete(id);
    // Seed the drag-to-scale reference with the box's current size, so the first edge-drag
    // measures against something real.
    const w2 = windows.get(id);
    if (w2 && !w2.isDestroyed()) {
      const [w, h] = w2.getSize();
      resizeRefByWidget.set(id, { w, h });
    }
  }
  return locked;
}

// Master unlock control on the Overlay Auras page. A toggle rather than a
// one-shot action so the same button always puts things back - "unlock
// everything" with no matching "re-lock everything" would leave every aura
// click-catching with no obvious way out.
function setAllUnlocked(unlocked) {
  // force: false - see setLocked. Unlocking everything must not haul every aura the current
  // profile has switched off onto the screen along with the ones you can actually see.
  for (const config of widgetStore.getAll()) setLocked(config.id, !unlocked, { force: false });
  return unlocked;
}

// Note 4: a temporary "clear the screen" override for doing other UI work. Deliberately not
// persisted (see masterHidden), and deliberately beats unlock (see shouldBeOnScreen).
function setMasterHidden(hidden) {
  const next = !!hidden;
  if (next === masterHidden) return masterHidden;
  masterHidden = next;
  // One decision function rather than repeating the override rules here.
  for (const config of widgetStore.getAll()) applyVisibility(config);
  return masterHidden;
}

function isMasterHidden() {
  return masterHidden;
}

// "Show example content" - a persistent toggle (not the old timed flash). While an aura is in
// preview, its overlay window is kept on screen (like a hand-unlock - see forceShown) and the
// renderer fills it with a sample tile whenever it has nothing real to show. Runtime-only, same
// reasoning as masterHidden: a forgotten preview surviving a restart would look like phantom buffs.
const previewShown = new Set(); // ids currently in preview

function isPreviewShown(id) {
  return previewShown.has(id);
}
function isPreviewAll() {
  const all = widgetStore.getAll();
  return all.length > 0 && all.every((c) => previewShown.has(c.id));
}
// The button toggles on THIS: any aura previewing at all. isPreviewAll only reports "literally
// every aura", which reads as OFF the moment one aura is created after the toggle or dropped from
// preview individually - and then the button turns MORE on instead of clearing. "any" makes one
// press always clear the lot.
function isPreviewAny() {
  return previewShown.size > 0;
}

function setPreview(id, enabled) {
  const config = widgetStore.getById(id);
  if (!config) return null;
  if (enabled) previewShown.add(id);
  else previewShown.delete(id);

  let win = windows.get(id);
  if (enabled && !win) {
    createWidgetWindow(config); // its ready-to-show handler shows it (shouldBeOnScreen is true now)
    win = windows.get(id);
  }
  const send = () => {
    const w = windows.get(id);
    if (w && !w.isDestroyed()) w.webContents.send('widget:previewMode', { enabled: !!enabled });
  };
  if (win && !win.isDestroyed()) {
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
  }
  applyVisibility(config); // show it now, or hand it back to the normal rules when turned off
  return config;
}

function setPreviewAll(enabled) {
  for (const config of widgetStore.getAll()) setPreview(config.id, enabled);
}

// Kept name for the existing IPC/preload/button - now a toggle rather than a timed flash.
function previewWidget(id) {
  setPreview(id, !previewShown.has(id));
  return { previewing: previewShown.has(id) };
}

// QOL #10. Runtime-only (see soundsMuted's declaration). Re-pushes `audible` to every open aura
// window - it does not touch visibility, so nothing appears or disappears.
function setSoundsMuted(muted) {
  const next = !!muted;
  if (next === soundsMuted) return soundsMuted;
  soundsMuted = next;
  for (const config of widgetStore.getAll()) pushAudible(config);
  return soundsMuted;
}

function isSoundsMuted() {
  return soundsMuted;
}

// On-screen unlocked auras and their current window rects - for hanging a nudge-pad window above
// each one during "Unlock all auras" (see nudgePadWindow.js).
function getVisibleUnlockedBounds() {
  const out = [];
  for (const config of widgetStore.getAll()) {
    if (isLocked(config.id)) continue;
    const win = windows.get(config.id);
    if (win && !win.isDestroyed() && win.isVisible()) out.push({ id: config.id, bounds: getWidgetBounds(config.id) });
  }
  return out;
}

function areAllUnlocked() {
  const all = widgetStore.getAll();
  return all.length > 0 && all.every((c) => isUnlocked(c.id));
}

function isUnlocked(id) {
  return runtimeLock.get(id) === false;
}

// Only recovery path for a widget that's been dragged off-screen, or whose
// saved position sat on a monitor that's since been disconnected - moves
// it back to the default corner of the (now-current) primary display.
// Doesn't touch size, only position, and clears any currently-reserved
// originX compensation (see fitToContent's comment) so the 'moved' handler
// saves this exact position back, not that offset re-applied to it.
function resetPosition(id) {
  const win = windows.get(id);
  if (!win) return null;
  const pos = getDefaultPosition();
  originXByWidget.set(id, 0);
  lastPosByWidget.set(id, [pos.x, pos.y]); // a reset moves this aura only, never its group
  win.setPosition(pos.x, pos.y);
  widgetStore.savePosition(id, pos);
  onWidgetMoved(id, getWidgetBounds(id));
  return widgetStore.getById(id);
}

function setOnWidgetMovedFn(fn) {
  if (typeof fn === 'function') onWidgetMoved = fn;
}

function getWidgetBounds(id) {
  const win = windows.get(id);
  if (!win || win.isDestroyed()) return null;
  const [x, y] = win.getPosition();
  const [width, height] = win.getSize();
  return { x, y, width, height };
}

// Move an aura's window by (dx, dy) screen pixels and persist it. Used by the move HUD's nudge
// arrows. A nudge is a deliberate placement, so it saves the same canonical anchor a real drag
// does (see the 'moved' handler) - applyPendingFit re-centres on the LIVE window position on
// re-lock, so the nudged spot is kept without any extra bookkeeping here.
function nudgeWidget(id, dx, dy, { solo = false } = {}) {
  const win = windows.get(id);
  if (!win || win.isDestroyed()) return null;
  const [x, y] = win.getPosition();
  let nx = x + Math.round(Number(dx) || 0);
  let ny = y + Math.round(Number(dy) || 0);
  if (positionSnap.active(id)) {
    nx = positionSnap.snap(nx);
    ny = positionSnap.snap(ny);
  }
  lastPosByWidget.set(id, [nx, ny]);
  win.setPosition(nx, ny);
  const originX = originXByWidget.get(id) || 0;
  widgetStore.savePosition(id, { x: nx + originX, y: ny });
  // "Move together": the group moves by the same (snapped) amount - unless Alt was held on the
  // arrow (solo), which moves just this one, same as an Alt-drag.
  for (const other of solo ? [] : followersOf(id)) shiftWidget(other, nx - x, ny - y);
  onWidgetMoved(id, getWidgetBounds(id));
  return getWidgetBounds(id);
}

// Put an aura's window at an explicit position - one or both axes; an axis left undefined is kept
// where it is. Used by the move HUD's "centre on screen" buttons, so unlike nudgeWidget it does
// NOT snap to grid (centre means centre). Persists the same canonical anchor a drag/nudge does.
function placeWidget(id, { x, y } = {}) {
  const win = windows.get(id);
  if (!win || win.isDestroyed()) return null;
  const [cx, cy] = win.getPosition();
  const nx = typeof x === 'number' ? Math.round(x) : cx;
  const ny = typeof y === 'number' ? Math.round(y) : cy;
  lastPosByWidget.set(id, [nx, ny]);
  win.setPosition(nx, ny);
  const originX = originXByWidget.get(id) || 0;
  widgetStore.savePosition(id, { x: nx + originX, y: ny });
  for (const other of followersOf(id)) shiftWidget(other, nx - cx, ny - cy);
  onWidgetMoved(id, getWidgetBounds(id));
  return getWidgetBounds(id);
}

// The move panel's Undo / Redo (owner, 16 Oct). A snapshot is where one aura is: its window (if it
// has one) and its saved position (which differs from the window by the fit offset, and is all a
// windowless aura - switched off on this profile - has). Restoring puts both back exactly, and
// moves ONLY that aura: lastPosByWidget first so its 'move' measures 0 (no followers dragged), and
// movedGuard so the drop handler neither snaps it nor saves over the restored position.
function getPositionSnapshot(id) {
  const win = windows.get(id);
  const config = widgetStore.getById(id);
  if (!config) return null;
  return {
    win: win && !win.isDestroyed() ? win.getPosition() : null,
    saved: config.position ? { ...config.position } : null,
  };
}

function applyPositionSnapshot(id, snap) {
  if (!snap || !widgetStore.getById(id)) return;
  const win = windows.get(id);
  if (snap.win && win && !win.isDestroyed()) {
    lastPosByWidget.set(id, [snap.win[0], snap.win[1]]);
    movedGuard.add(id);
    win.setPosition(snap.win[0], snap.win[1]);
    movedGuard.delete(id);
  }
  if (snap.saved) widgetStore.savePosition(id, { ...snap.saved });
  if (win && !win.isDestroyed()) onWidgetMoved(id, getWidgetBounds(id));
}

function toggleLock(id) {
  return setLocked(id, !isLocked(id));
}

function isLocked(id) {
  return runtimeLock.get(id) !== false;
}

function setDisplayMode(id, mode) {
  const config = widgetStore.update(id, { displayMode: normalizeDisplayMode(mode) });
  pushConfigChanged(id);
  applyVisibility(config);
  const win = windows.get(id);
  if (win && config) win.setIgnoreMouseEvents(shouldIgnoreMouse(config), { forward: true });
  return config;
}

function setTimerFormat(id, format) {
  const config = widgetStore.update(id, { timerFormat: format });
  pushConfigChanged(id);
  return config;
}

function setTextSize(id, size) {
  const config = widgetStore.update(id, { textSize: size });
  pushConfigChanged(id);
  return config;
}

function setIconSize(id, size) {
  const config = widgetStore.update(id, { iconSize: size });
  pushConfigChanged(id);
  return config;
}

function setContentAnchor(id, anchor) {
  const config = widgetStore.update(id, { contentAnchor: anchor });
  pushConfigChanged(id);
  return config;
}

function setIconsPerRow(id, count) {
  const config = widgetStore.update(id, { iconsPerRow: count });
  pushConfigChanged(id);
  return config;
}

function setRowSize(id, size) {
  const config = widgetStore.update(id, { rowSize: size });
  pushConfigChanged(id);
  return config;
}

function setSortOrder(id, order) {
  const config = widgetStore.update(id, { sortOrder: order });
  pushConfigChanged(id);
  return config;
}

function setSortDirection(id, value) {
  const config = widgetStore.update(id, { sortDirection: value === 'desc' ? 'desc' : 'asc' });
  pushConfigChanged(id);
  return config;
}

function setLowTimeThreshold(id, seconds) {
  const config = widgetStore.update(id, { lowTimeThresholdSec: seconds });
  pushConfigChanged(id);
  return config;
}

function setCategoryBorders(id, enabled) {
  const config = widgetStore.update(id, { categoryBordersEnabled: !!enabled });
  pushConfigChanged(id);
  return config;
}

function setCategoryBorderWidth(id, px) {
  // Clamped here rather than left to normalizeWidget alone - that only re-derives a value at
  // store load, so update() (a plain Object.assign onto whatever getById already returned) would
  // otherwise let a stray IPC call or a corrupted share code write anything at all until the next
  // restart. 1-6: 1 is the original fixed width, 6 is where a tile's own art starts disappearing
  // under its own edge rather than being framed by it.
  const n = Number(px);
  const clamped = Number.isFinite(n) ? Math.max(1, Math.min(6, Math.round(n))) : 1;
  const config = widgetStore.update(id, { categoryBorderWidthPx: clamped });
  pushConfigChanged(id);
  return config;
}

// Notes 11/16/17. Turning this on does two things at once, and they have to stay together: the
// aura starts DRAWING debuffs on enemies, and the engine starts DETECTING them for the spells this
// aura watches (see getEnemyDebuffNames). Split across two switches, someone would inevitably end
// up with one on and the other off, and the aura would sit there empty with no way to tell why.
function setTrackOnEnemies(id, enabled) {
  const config = widgetStore.update(id, { trackOnEnemies: !!enabled });
  pushConfigChanged(id);
  return config;
}

function setHideInfiniteBuffs(id, enabled) {
  const config = widgetStore.update(id, { hideInfiniteBuffs: !!enabled });
  pushConfigChanged(id);
  return config;
}

function setAllyDebuffAlert(id, enabled) {
  const config = widgetStore.update(id, { allyDebuffAlert: !!enabled });
  pushConfigChanged(id);
  return config;
}

// Note 40. The watching toggle on a Custom debuff aura - swaps which detection
// tier the engine uses for the spells this aura watches on enemies (see
// getEnemyDebuffNames/getAllyEnemyDebuffNames below), without touching
// trackOnEnemies itself.
function setDebuffCastBy(id, source) {
  const config = widgetStore.update(id, { debuffCastBy: source === 'ally' ? 'ally' : 'self' });
  pushConfigChanged(id);
  return config;
}

// Creates the label the first time it is switched on, then only ever shows and hides it. Deleting
// and recreating would throw away wherever she dragged it to, which is the one thing about it she
// will have taken any trouble over.
function setLoadoutLabelEnabled(enabled) {
  setLoadoutLabelEnabledState(enabled);
  saveLoadoutLabelEnabledFn(!!enabled);
  const config = enabled ? widgetStore.ensureLoadoutLabel() : widgetStore.getLoadoutLabel();
  if (!config) return { enabled: !!enabled, config: null };
  if (enabled && !windows.has(config.id)) createWidgetWindow(config);
  applyVisibility(config);
  pushConfigChanged(config.id);
  return { enabled: !!enabled, config };
}

// Persisting is the caller's job - widgetManager has no store of its own for app-wide settings.
let saveLoadoutLabelEnabledFn = () => {};
function setSaveLoadoutLabelEnabledFn(fn) {
  saveLoadoutLabelEnabledFn = fn;
}

function isLoadoutLabelEnabled() {
  return loadoutLabelEnabled;
}

// Note 19. One setter for the damage meter's three options rather than three, because they are
// one subject and a caller that changes two of them should not need two round trips.
//
// The timeout is clamped HERE and not only in the slider's min/max: a share code is the one path
// by which a number this app never wrote can arrive, and a fightTimeoutSec of zero would end every
// fight the instant it started.
const DAMAGE_VALUE_MODES = ['total', 'dps', 'both'];
const DAMAGE_SCOPES = ['all', 'group', 'mine'];
const DAMAGE_TRACK_MODES = ['damage', 'healing', 'both'];

function setDamageOptions(
  id,
  { fightTimeoutSec, mineOnly, showTotalRow, valueMode, scope, showCharmedPetsRow, rowCap, trackMode, bothCycleSec, bothMode, damageColor, healColor } = {}
) {
  const changes = {};
  if (typeof fightTimeoutSec === 'number' && Number.isFinite(fightTimeoutSec)) {
    changes.fightTimeoutSec = Math.min(600, Math.max(1, Math.round(fightTimeoutSec)));
  }
  if (typeof mineOnly === 'boolean') changes.mineOnly = mineOnly;
  if (typeof showTotalRow === 'boolean') changes.showTotalRow = showTotalRow;
  if (DAMAGE_VALUE_MODES.includes(valueMode)) changes.damageValueMode = valueMode;
  if (DAMAGE_SCOPES.includes(scope)) changes.damageScope = scope;
  if (typeof showCharmedPetsRow === 'boolean') changes.showCharmedPetsRow = showCharmedPetsRow;
  if (typeof rowCap === 'number' && Number.isFinite(rowCap)) {
    changes.damageRowCap = Math.min(20, Math.max(1, Math.round(rowCap)));
  }
  if (DAMAGE_TRACK_MODES.includes(trackMode)) changes.damageTrackMode = trackMode;
  if (typeof bothCycleSec === 'number' && Number.isFinite(bothCycleSec)) {
    const r = Math.round(bothCycleSec);
    changes.damageBothCycleSec = r <= 0 ? 0 : Math.min(20, Math.max(1, r));
  }
  if (bothMode === 'combined' || bothMode === 'swap') changes.damageBothMode = bothMode;
  if (/^#[0-9a-fA-F]{6}$/.test(String(damageColor || ''))) changes.damageColor = String(damageColor).toLowerCase();
  if (/^#[0-9a-fA-F]{6}$/.test(String(healColor || ''))) changes.healColor = String(healColor).toLowerCase();
  const config = widgetStore.update(id, changes);
  pushConfigChanged(id);
  return config;
}

function setAlwaysOn(id, enabled) {
  const config = widgetStore.update(id, { alwaysOn: !!enabled });
  pushConfigChanged(id);
  return config;
}

// Note 21. Changes whether the aura is on screen right now, so it has to re-apply visibility as
// well as push - unlike every other per-aura toggle, which only changes how it draws.
function setVisibleInZones(id, zones) {
  const clean = Array.isArray(zones) ? zones.filter((z) => typeof z === 'string' && z.trim()) : [];
  const config = widgetStore.update(id, { visibleInZones: clean });
  if (config) applyVisibility(config);
  pushConfigChanged(id);
  return config;
}

// Content-type gates alongside the specific zone list above - "Raid" and "Group" toggles next to
// "Only in:". Same note 21 reasoning: visibility can change right here, so re-apply it rather than
// only pushing a config update.
function setVisibleInRaid(id, enabled) {
  const config = widgetStore.update(id, { visibleInRaid: !!enabled });
  if (config) applyVisibility(config);
  pushConfigChanged(id);
  return config;
}
function setVisibleInGroup(id, enabled) {
  const config = widgetStore.update(id, { visibleInGroup: !!enabled });
  if (config) applyVisibility(config);
  pushConfigChanged(id);
  return config;
}

// Called when the log says the player has changed zone. Re-evaluates every aura, because a zone
// change can both hide and show, and only pushes work when the zone actually changed.
function applyZoneChange(zone) {
  if (!setCurrentZone(zone)) return currentZone;
  for (const config of widgetStore.getAll()) applyVisibility(config);
  return currentZone;
}

function setShowOnAllProfiles(id, enabled) {
  const config = widgetStore.update(id, { showOnAllProfiles: !!enabled });
  if (config) applyVisibility(config);
  pushConfigChanged(id);
  return config;
}

function setMergeSameDuration(id, enabled) {
  const config = widgetStore.update(id, { mergeSameDuration: !!enabled });
  pushConfigChanged(id);
  return config;
}

function setTextAuraMessage(id, message) {
  const config = widgetStore.update(id, { textAuraMessage: String(message == null ? '' : message) });
  pushConfigChanged(id);
  return config;
}

function setTextAuraInstantSec(id, seconds) {
  // Clamped in the store rather than here, so a share code goes through the same gate a slider
  // does - see clampInstantSec.
  const config = widgetStore.update(id, { textAuraInstantSec: clampInstantSec(Number(seconds)) });
  pushConfigChanged(id);
  return config;
}

function setStackTextLines(id, enabled) {
  const config = widgetStore.update(id, { stackTextLines: !!enabled });
  pushConfigChanged(id);
  return config;
}

function setMaxStackTextLines(id, count) {
  // Clamped here (2..4) the same way setTextAuraInstantSec clamps - update() deliberately does not
  // normalize, so a bad slider/share value has to be caught on the way through a setter.
  const config = widgetStore.update(id, { maxStackTextLines: clampStackTextLines(count) });
  pushConfigChanged(id);
  return config;
}

function setTextAuraSize(id, size) {
  const config = widgetStore.update(id, { textAuraSize: Number(size) || 32 });
  pushConfigChanged(id);
  return config;
}

function setLandingGlowEnabled(id, enabled) {
  const config = widgetStore.update(id, { landingGlowEnabled: enabled });
  pushConfigChanged(id);
  return config;
}

function setHideBardSongs(id, hide) {
  const config = widgetStore.update(id, { hideBardSongs: hide });
  pushConfigChanged(id);
  return config;
}

function setShowRowIcon(id, enabled) {
  const config = widgetStore.update(id, { showRowIcon: enabled });
  pushConfigChanged(id);
  return config;
}

function setMirrorRowDirection(id, enabled) {
  const config = widgetStore.update(id, { mirrorRowDirection: enabled });
  pushConfigChanged(id);
  return config;
}

function setShowIconLabel(id, enabled) {
  const config = widgetStore.update(id, { showIconLabel: enabled });
  pushConfigChanged(id);
  return config;
}

function setIconDepletionShade(id, value) {
  const config = widgetStore.update(id, { iconDepletionShade: value });
  pushConfigChanged(id);
  return config;
}

function setCooldownDim(id, enabled) {
  const config = widgetStore.update(id, { cooldownDim: !!enabled });
  pushConfigChanged(id);
  return config;
}

function setTimerColorRamp(id, enabled) {
  const config = widgetStore.update(id, { timerColorRamp: enabled });
  pushConfigChanged(id);
  return config;
}

function setExpiredLingerSec(id, seconds) {
  const config = widgetStore.update(id, { expiredLingerSec: Math.max(0, Math.min(6, Number(seconds) || 0)) });
  pushConfigChanged(id);
  return config;
}

// Profile membership IS this widget's on/off control (see
// isVisibleForActiveProfile) - ticking/unticking the currently active
// profile here has to show/hide it immediately, which is the whole point of
// there being no separate global enable toggle.
function setActiveProfileIds(id, profileIds) {
  const config = widgetStore.update(id, { activeProfileIds: profileIds });
  if (!config) return null;
  applyVisibility(config);
  pushConfigChanged(id);
  return config;
}

// Called by main.js when a profile is deleted - no pushConfigChanged loop
// needed here (unlike most mutations) since the renderer already refreshes
// its whole widget list in response to the profiles:changed broadcast that
// accompanies a deletion. Visibility IS re-applied though: dropping a
// deleted profile can leave a widget with an empty membership list, which
// now means "visible on every profile".
function removeProfileFromAllWidgets(profileId) {
  widgetStore.removeProfileFromAllWidgets(profileId);
  applyProfileVisibility();
}

function setGroupAllyBuffs(id, value) {
  const config = widgetStore.update(id, { groupAllyBuffs: value });
  pushConfigChanged(id);
  return config;
}

function setAllyGroupBy(id, value) {
  const config = widgetStore.update(id, { allyGroupBy: value === 'buff' ? 'buff' : 'ally' });
  pushConfigChanged(id);
  return config;
}

function setGroupAllyDirection(id, value) {
  const config = widgetStore.update(id, { groupAllyDirection: value });
  pushConfigChanged(id);
  return config;
}

function setShowDebuffSongs(id, value) {
  const config = widgetStore.update(id, { showDebuffSongs: value });
  pushConfigChanged(id);
  return config;
}

function setSplitSongsByType(id, value) {
  const config = widgetStore.update(id, { splitSongsByType: value });
  pushConfigChanged(id);
  return config;
}

function setHideAllyNameOnTile(id, value) {
  const config = widgetStore.update(id, { hideAllyNameOnTile: value });
  pushConfigChanged(id);
  return config;
}

function setTimerTextColor(id, value) {
  const config = widgetStore.update(id, { timerTextColor: value });
  pushConfigChanged(id);
  return config;
}

function setLabelTextColor(id, value) {
  const config = widgetStore.update(id, { labelTextColor: value });
  pushConfigChanged(id);
  return config;
}

function setIconMargin(id, value) {
  const config = widgetStore.update(id, { iconMarginPx: value });
  pushConfigChanged(id);
  return config;
}

function setIconLabelSize(id, size) {
  const config = widgetStore.update(id, { iconLabelSize: size });
  pushConfigChanged(id);
  return config;
}

function setIconLabelAnchor(id, anchor) {
  const config = widgetStore.update(id, { iconLabelAnchor: anchor });
  pushConfigChanged(id);
  return config;
}

function setWrapText(id, enabled) {
  const config = widgetStore.update(id, { wrapText: enabled });
  pushConfigChanged(id);
  return config;
}

function setIconJustify(id, value) {
  const config = widgetStore.update(id, { iconJustify: value });
  pushConfigChanged(id);
  return config;
}

function setTextJustify(id, value) {
  const config = widgetStore.update(id, { textJustify: value });
  pushConfigChanged(id);
  return config;
}

function setMaxDurationFilter(id, seconds) {
  const config = widgetStore.update(id, { maxDurationFilterSec: seconds });
  pushConfigChanged(id);
  return config;
}

function setSoundOnLand(id, enabled) {
  const config = widgetStore.update(id, { soundOnLand: enabled });
  pushConfigChanged(id);
  return config;
}

function setSoundOnExpire(id, enabled) {
  const config = widgetStore.update(id, { soundOnExpire: enabled });
  pushConfigChanged(id);
  return config;
}

function setSoundWarningSec(id, seconds) {
  const config = widgetStore.update(id, { soundWarningSec: seconds });
  pushConfigChanged(id);
  return config;
}

function setSoundCooldownSec(id, seconds) {
  const config = widgetStore.update(id, { soundCooldownSec: clampSoundCooldownSec(seconds) });
  pushConfigChanged(id);
  return config;
}

function setSoundWarningLoopSec(id, seconds) {
  const config = widgetStore.update(id, { soundWarningLoopSec: seconds });
  pushConfigChanged(id);
  return config;
}

function setLandSoundId(id, soundId) {
  const config = widgetStore.update(id, { landSoundId: soundId });
  pushConfigChanged(id);
  return config;
}

function setExpireSoundId(id, soundId) {
  const config = widgetStore.update(id, { expireSoundId: soundId });
  pushConfigChanged(id);
  return config;
}

function setWarningSoundId(id, soundId) {
  const config = widgetStore.update(id, { warningSoundId: soundId });
  pushConfigChanged(id);
  return config;
}

function setAlertVolume(id, volume) {
  const config = widgetStore.update(id, { alertVolume: volume });
  pushConfigChanged(id);
  return config;
}

function setListWidth(id, width) {
  const config = widgetStore.update(id, { listWidth: width });
  pushConfigChanged(id);
  return config;
}

function setLockoutOptions(id, { triggerWord, autoHideSec } = {}) {
  const patch = {};
  if (typeof triggerWord === 'string') patch.lockoutTriggerWord = cleanLockoutTriggerWord(triggerWord);
  if (autoHideSec != null) patch.lockoutAutoHideSec = clampLockoutAutoHideSec(autoHideSec);
  if (!Object.keys(patch).length) return getWidgetConfig(id);
  const config = widgetStore.update(id, patch);
  pushConfigChanged(id);
  return config;
}

function setOpacity(id, opacity) {
  const config = widgetStore.update(id, { opacity });
  const win = windows.get(id);
  if (win) win.setOpacity(opacity);
  pushConfigChanged(id);
  return config;
}

function setName(id, name) {
  return widgetStore.update(id, { name });
}

function setBuffFilter(id, mode, names) {
  const config = widgetStore.update(id, { buffFilterMode: mode, buffNames: names });
  pushConfigChanged(id);
  return config;
}

function setBuffSource(id, source) {
  // 'customTimer' is accepted only for a TEXT AURA. Every other aura has its source fixed when
  // it is created, deliberately (see defaultCustomWidget's note on the field), and this coercion
  // is what enforces that.
  //
  // A text aura is the exception because its whole purpose is to react to something happening,
  // and the thing worth reacting to is as often a line of log text as it is a buff. Its button in
  // the add-aura list says so in as many words, which is the other reason this has to hold: an
  // option promised in the copy and refused by the code is worse than one never offered.
  const current = widgetStore.getById(id);
  const isAnnouncer = isTextAura(current);
  const allowed = isAnnouncer ? ['self', 'ally', 'customTimer'] : ['self', 'ally'];
  const config = widgetStore.update(id, { buffSource: allowed.includes(source) ? source : 'self' });
  pushConfigChanged(id);
  return config;
}

// Every spell any aura has asked to watch on enemies, lowercased.
//
// Rebuilt on each call rather than cached, for the same reason customTimerEngine rebuilds its
// trigger list: it is trivially cheap at realistic aura counts, and a cache here would need
// invalidating on every create, delete, import, filter edit and profile switch - five chances to
// get it wrong for no measurable gain.
//
// Deliberately NOT filtered by the active profile. An aura switched off for this loadout should
// not silently change what the ENGINE is willing to detect: that would make detection depend on
// which profile happened to be selected, which is the kind of thing nobody ever works out.
function getEnemyDebuffNames() {
  const names = new Set();
  for (const config of widgetStore.getAll()) {
    if (!config.trackOnEnemies) continue;
    if (config.debuffCastBy === 'ally') continue;
    for (const name of config.buffNames || []) names.add(String(name).toLowerCase());
  }
  return names;
}

// Note 40. Same shape as getEnemyDebuffNames above, but for auras switched to
// 'ally' mode - spells watched on an enemy without requiring the player to be
// the caster. Kept as a separate function/set rather than a flag returned
// alongside the first, because buffEngine already injects the two modes
// through two separate setters (setEnemyDebuffNamesFn/
// setAllyEnemyDebuffNamesFn) that gate genuinely different code paths.
function getAllyEnemyDebuffNames() {
  const names = new Set();
  for (const config of widgetStore.getAll()) {
    if (!config.trackOnEnemies) continue;
    if (config.debuffCastBy !== 'ally') continue;
    for (const name of config.buffNames || []) names.add(String(name).toLowerCase());
  }
  return names;
}

// Every spell any TEXT aura has asked to be warned about when somebody else casts it.
//
// Same shape and the same reasoning as getEnemyDebuffNames above, including not filtering by the
// active profile: what the engine is willing to notice should not depend on which loadout happens
// to be selected.
function getAllyDebuffAlertNames() {
  const names = new Set();
  for (const config of widgetStore.getAll()) {
    if (!config.allyDebuffAlert) continue;
    for (const name of config.buffNames || []) names.add(String(name).toLowerCase());
  }
  return names;
}

function getAllWidgetConfigs() {
  return widgetStore.getAll();
}

function getWidgetConfig(id) {
  return widgetStore.getById(id);
}

module.exports = {
  initWidgets,
  setTestBenchMode,
  setCooldownDim,
  setCustomTimerGroup,
  setCustomTimerOff,
  addTriggerGroup,
  setActiveProfileIdFn,
  setActiveProfileNameFn,
  createCustomWidget,
  createAllyBuffsWidget,
  createBardSongsWidget,
  createRaidNamedWidget,
  createModuleAuraWidget,
  createDebuffWidget,
  createDamageMeterWidget,
  createLockoutBoardWidget,
  createFirstAggroWidget,
  createZoneTimerWidget,
  createStanceWidget,
  createLohHtCooldownWidget,
  setDamageOptions,
  createTravelGuideWidget,
  setTravelDestination,
  setTravelIncludeSuccor,
  peekShareCode,
  createTextAuraWidget,
  createBuffTimerWidget,
  createCooldownTimerWidget,
  exportWidget,
  peekWidgetCode,
  importWidget,
  duplicateWidget,
  applyCodeToSelfBuffs,
  deleteWidget,
  recreateCrashedWindow,
  reorderWidgets,
  getFolders,
  createFolder,
  renameFolder,
  deleteFolder,
  setFolderCollapsed,
  setFolderLinked,
  toggleFolderOnProfile,
  getLinkedGroup,
  setGroupFollowFn,
  setSoloDragFn,
  setGroupHighlight,
  reorderFolders,
  setWidgetFolder,
  resetWidgetToDefault,
  applyProfileVisibility,
  setForegroundHidden,
  setMasterHidden,
  previewWidget,
  setPreview,
  setPreviewAll,
  isPreviewShown,
  isPreviewAll,
  isPreviewAny,
  isSoundsMuted,
  setSoundsMuted,
  isMasterHidden,
  shouldBeAudible,
  // Exported for test/visibility.test.js. Nothing in the app calls it from outside this module -
  // it is exported because it is the single decision function for what appears on screen, and a
  // rule this dense is worth being able to drive directly rather than infer from side effects.
  shouldBeOnScreen,
  shouldIgnoreMouse,
  setAllUnlocked,
  areAllUnlocked,
  getVisibleUnlockedBounds,
  setLocked,
  toggleLock,
  resetPosition,
  isLocked,
  isUnlocked,
  nudgeWidget,
  placeWidget,
  getPositionSnapshot,
  applyPositionSnapshot,
  getWidgetBounds,
  setOnWidgetMovedFn,
  setDisplayMode,
  setTimerFormat,
  setTextSize,
  setIconSize,
  setContentAnchor,
  setIconsPerRow,
  setRowSize,
  setSortOrder,
  setSortDirection,
  setLowTimeThreshold,
  setLandingGlowEnabled,
  setMergeSameDuration,
  setCategoryBorders,
  setCategoryBorderWidth,
  setTrackOnEnemies,
  setHideInfiniteBuffs,
  setDebuffCastBy,
  setAllyDebuffAlert,
  setAlwaysOn,
  setShowOnAllProfiles,
  setVisibleInZones,
  setVisibleInRaid,
  setVisibleInGroup,
  applyZoneChange,
  getCurrentZone,
  getZoneEnteredAt,
  isVisibleInCurrentZone,
  setLoadoutLabelEnabled,
  setLoadoutLabelEnabledState,
  setSaveLoadoutLabelEnabledFn,
  isLoadoutLabelEnabled,
  setTextAuraMessage,
  setTextAuraSize,
  setTextAuraInstantSec,
  setStackTextLines,
  setMaxStackTextLines,
  setHideBardSongs,
  setMaxDurationFilter,
  setShowRowIcon,
  setMirrorRowDirection,
  setShowIconLabel,
  setIconDepletionShade,
  setTimerColorRamp,
  setExpiredLingerSec,
  setActiveProfileIds,
  removeProfileFromAllWidgets,
  setGroupAllyBuffs,
  setAllyGroupBy,
  setShowDebuffSongs,
  setSplitSongsByType,
  setGroupAllyDirection,
  setHideAllyNameOnTile,
  setTimerTextColor,
  setLabelTextColor,
  setIconMargin,
  setIconLabelSize,
  setIconLabelAnchor,
  setWrapText,
  setIconJustify,
  setTextJustify,
  setSoundOnLand,
  setSoundOnExpire,
  setSoundWarningSec,
  setSoundWarningLoopSec,
  setSoundCooldownSec,
  setLandSoundId,
  setExpireSoundId,
  setWarningSoundId,
  setAlertVolume,
  setListWidth,
  setLockoutOptions,
  setOpacity,
  setName,
  setBuffFilter,
  setBuffSource,
  addCustomTimer,
  setTriggerDurationSec,
  setTriggerCombineMode,
  setAndWindowSec,
  setReverseDetection,
  setDynamicChatTimer,
  setScale,
  updateCustomTimer,
  removeCustomTimer,
  excludeBuff,
  unexcludeBuff,
  setAlwaysShowBuff,
  fitToContent,
  getAllWidgetConfigs,
  getEnemyDebuffNames,
  getAllyEnemyDebuffNames,
  getAllyDebuffAlertNames,
  getWidgetConfig,
  isVisibleForActiveProfile,
};
