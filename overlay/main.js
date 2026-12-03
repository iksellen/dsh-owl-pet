// Overlay window for the owl pet. Runs as a separate Electron app:
//   electron.exe <this-directory>
// Bridge: a loopback HTTP server. The plugin posts notifications to
//   POST http://127.0.0.1:<port>/notify   with header  x-owl-token: <token>
// and reads <port, token> from the state file at $OWL_STATE. stdin is not used:
// Electron on Windows closes it right after startup.
//
// One fixed stage (440x360, anchored bottom-right) holds three visual modes:
//   expanded — one letter with the owl
//   mini     — the owl alone, small, in the corner
//   history  — the owl plus the last messages with a scrollbar
// The stage never resizes; the owl and the panel animate inside it, so the icon
// does not jump when a mode changes.
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { app, BrowserWindow, ipcMain, screen, globalShortcut } = require('electron');

const DIR = __dirname;
const LOG = process.env.OWL_LOG || '';
const STATE_FILE = process.env.OWL_STATE || '';
const CLICK_FILE = process.env.OWL_CLICK || '';
const HISTORY_FILE = process.env.OWL_HISTORY || '';
const SETTINGS_FILE = process.env.OWL_SETTINGS || '';
const SHOT_FILE = process.env.OWL_SHOT || '';
const HOTKEY_ENV = (process.env.OWL_HOTKEY || '').trim();
// Хост передаёт своё решение по автозапуску: конфиг сильнее дефолта окна, а сохранённый
// файл настроек сильнее и того, и другого.
const START_WITH_DSH_ENV = (process.env.OWL_START_WITH_DSH || '').trim();
// Отладочные маршруты и снимки существуют только при явно включённой отладке.
const DEBUG = process.env.OWL_DEBUG === '1';
const TOKEN = crypto.randomUUID();

const I18N_DIR = path.join(DIR, '..', 'i18n');
const LANG_ENV = (process.env.OWL_LANG || '').trim();
const dictionaries = new Map();
let language = 'ru';
let messages = {};

/** 'ru' | 'en' | 'zh-CN' для значения настройки; '' — если язык не распознан. */
function normalizeLanguage(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  if (text.startsWith('zh')) return 'zh-CN';
  if (text.startsWith('en')) return 'en';
  if (text.startsWith('ru')) return 'ru';
  return '';
}

/** Допустимое значение настройки: 'auto' или код языка. */
function normalizeLanguageSetting(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text || text === 'auto') return 'auto';
  return normalizeLanguage(text) || 'auto';
}

function systemLanguage() {
  let tag = '';
  try { tag = app.getLocale() || ''; } catch (e) { /* до ready локаль недоступна */ }
  return normalizeLanguage(tag) || 'ru';
}

function resolveLanguage(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text || text === 'auto') return systemLanguage();
  return normalizeLanguage(text) || systemLanguage();
}

function loadMessages(code) {
  if (dictionaries.has(code)) return dictionaries.get(code);
  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(I18N_DIR, code + '.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch (e) { /* словаря нет — останутся ключи */ }
  if (Object.keys(data).length === 0 && code !== 'ru') data = loadMessages('ru');
  dictionaries.set(code, data);
  return data;
}

function applyLanguage(value) {
  language = resolveLanguage(value);
  messages = loadMessages(language);
  note('language ' + language + ' (setting ' + String(value || 'auto') + ')');
  return language;
}

function t(key, params = {}) {
  const template = messages[key] ?? loadMessages('ru')[key] ?? key;
  return String(template).replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])));
}

const STAGE = { width: 440, height: 360, margin: 16 };
const HISTORY_LIMIT = 50;

/** Типы событий по умолчанию приходят из конфига плагина — окно не должно их терять. */
function typesFromEnv() {
  const base = { approval: true, job: true, schedule: true, goal: true };
  try {
    const parsed = JSON.parse(process.env.OWL_TYPES || '{}');
    if (parsed && typeof parsed === 'object') {
      for (const key of Object.keys(base)) {
        if (typeof parsed[key] === 'boolean') base[key] = parsed[key];
      }
    }
  } catch (e) { /* битый env — остаются значения по умолчанию */ }
  return base;
}

const DEFAULT_SETTINGS = {
  hotkey: HOTKEY_ENV || 'CommandOrControl+Alt+O',
  scale: 1,
  smoothing: 0.45,
  owlColor: '#f4f7fa',
  owlShade: '#d8e2ec',
  sound: true,
  volume: 0.6,
  flutter: true,
  startWithDsh: START_WITH_DSH_ENV !== '0',
  types: typesFromEnv(),
  quietHours: {
    from: String(process.env.OWL_QUIET_FROM || ''),
    to: String(process.env.OWL_QUIET_TO || ''),
  },
  minGapMs: Number(process.env.OWL_MIN_GAP) >= 0 ? Number(process.env.OWL_MIN_GAP) : 10000,
  muteUntil: 0,
  language: normalizeLanguageSetting(LANG_ENV),
};

let settings = { ...DEFAULT_SETTINGS, types: { ...DEFAULT_SETTINGS.types }, quietHours: { ...DEFAULT_SETTINGS.quietHours } };
let hotkeyRegistered = false;

function note(message) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, new Date().toISOString() + ' [overlay] ' + message + '\n'); } catch (e) { /* ignore */ }
}

note('boot pid=' + process.pid + ' electron=' + process.versions.electron);
const electronMajor = Number(String(process.versions.electron || '').split('.')[0]);
if (electronMajor && electronMajor < 43) {
  note('warning: Electron ' + process.versions.electron + ' is older than 43; window behaviour may differ');
}
process.on('uncaughtException', (error) => note('uncaught: ' + (error && error.stack ? error.stack : error)));

let win = null;
let settingsWin = null;
let menuWin = null;
let rendererReady = false;
let mode = 'mini';
let side = 'right';
let current = null;
let history = [];
let idleTimer = null;
let dragState = null;
let dragTimer = null;
let hoverTimer = null;
let interactive = false;

const OWL_BASE = { mini: 64, expanded: 100, history: 112 };

function owlPixels() {
  const base = OWL_BASE[mode] || OWL_BASE.expanded;
  return Math.round(base * (Number(settings.scale) || 1));
}

function owlCenterX(bounds) {
  const px = owlPixels();
  return bounds.x + (side === 'right' ? STAGE.width - 10 - px / 2 : 10 + px / 2);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function normalizeTypes(input, fallback) {
  const base = { ...(fallback || DEFAULT_SETTINGS.types) };
  if (input && typeof input === 'object') {
    for (const key of Object.keys(base)) {
      if (typeof input[key] === 'boolean') base[key] = input[key];
    }
  }
  return base;
}

function normalizeQuiet(input, fallback) {
  const source = input && typeof input === 'object' ? input : (fallback || DEFAULT_SETTINGS.quietHours);
  const time = (value) => {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '';
    return /^([01]?\d|2[0-3]):[0-5]\d$/.test(text) ? text : '';
  };
  const from = time(source.from);
  const to = time(source.to);
  // Один край без другого — не тихие часы, а опечатка: сохраняем как «выключено».
  return from && to ? { from, to } : { from: '', to: '' };
}

function normalizeGap(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(60 * 60 * 1000, Math.max(0, Math.round(number)));
}

function normalizeMute(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function loadSettings() {
  if (!SETTINGS_FILE) return;
  const stored = loadJson(SETTINGS_FILE, null);
  applyStoredSettings(stored && typeof stored === 'object' ? stored : {});
}

function applyStoredSettings(stored) {
  settings = {
    ...DEFAULT_SETTINGS,
    ...stored,
    types: normalizeTypes(stored.types),
    quietHours: normalizeQuiet(stored.quietHours),
    minGapMs: normalizeGap(stored.minGapMs, DEFAULT_SETTINGS.minGapMs),
    muteUntil: normalizeMute(stored.muteUntil),
    language: normalizeLanguageSetting(stored.language || DEFAULT_SETTINGS.language),
  };
  settings.scale = Math.min(1.6, Math.max(0.8, Number(settings.scale) || 1));
  settings.sound = settings.sound !== false;
  settings.volume = clampVolume(settings.volume, DEFAULT_SETTINGS.volume);
  settings.flutter = settings.flutter !== false;
  settings.startWithDsh = settings.startWithDsh !== false;
}

function clampVolume(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

/** Пишет файл настроек: его же читает хост, чтобы знать типы, тишину и интервал. */
function persistSettings() {
  if (!SETTINGS_FILE) return;
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch (e) { note('settings write failed: ' + (e && e.message)); }
}

function settingsForUi() {
  return { ...settings, hotkeyRegistered, resolvedLanguage: language, strings: messages };
}

function broadcastSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings:state', settingsForUi());
}

function saveSettings(next) {
  const previous = settings;
  settings = {
    hotkey: String(next.hotkey || DEFAULT_SETTINGS.hotkey).trim() || DEFAULT_SETTINGS.hotkey,
    scale: Math.min(1.6, Math.max(0.8, Number(next.scale) || 1)),
    smoothing: Math.min(1, Math.max(0.1, Number(next.smoothing) || DEFAULT_SETTINGS.smoothing)),
    owlColor: /^#[0-9a-f]{6}$/i.test(String(next.owlColor || '')) ? String(next.owlColor) : DEFAULT_SETTINGS.owlColor,
    owlShade: /^#[0-9a-f]{6}$/i.test(String(next.owlShade || '')) ? String(next.owlShade) : DEFAULT_SETTINGS.owlShade,
    sound: next.sound === undefined ? previous.sound : Boolean(next.sound),
    volume: clampVolume(next.volume, previous.volume),
    flutter: next.flutter === undefined ? previous.flutter : Boolean(next.flutter),
    startWithDsh: next.startWithDsh === undefined ? previous.startWithDsh : Boolean(next.startWithDsh),
    types: normalizeTypes(next.types, previous.types),
    quietHours: normalizeQuiet(next.quietHours, previous.quietHours),
    minGapMs: normalizeGap(next.minGapMs, previous.minGapMs),
    // Тишину ставят из меню, а не из окна настроек: сохраняем, если её не трогали.
    muteUntil: next.muteUntil === undefined ? previous.muteUntil : normalizeMute(next.muteUntil),
    language: normalizeLanguageSetting(next.language === undefined ? previous.language : next.language),
  };
  persistSettings();
  applyLanguage(settings.language);
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setTitle(t('settings.title'));
  applyHotkey();
  pushState();
  broadcastSettings();
  note('settings saved hotkey=' + settings.hotkey + ' scale=' + settings.scale + ' color=' + settings.owlColor +
    ' sound=' + settings.sound + ' volume=' + settings.volume + ' flutter=' + settings.flutter +
    ' startWithDsh=' + settings.startWithDsh + ' types=' + JSON.stringify(settings.types) +
    ' quiet=' + settings.quietHours.from + '-' + settings.quietHours.to + ' gap=' + settings.minGapMs +
    ' mute=' + settings.muteUntil + ' language=' + settings.language + '/' + language);
}

function loadHistory() {
  if (!HISTORY_FILE) return;
  const stored = loadJson(HISTORY_FILE, null);
  if (Array.isArray(stored)) history = stored.slice(0, HISTORY_LIMIT);
}

function saveHistory() {
  if (!HISTORY_FILE) return;
  try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(0, HISTORY_LIMIT))); } catch (e) { /* non fatal */ }
}

/** Дисплей под курсором: на мультимониторной машине сова появляется там, где смотрят. */
function displayUnderCursor() {
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); } catch (e) { return screen.getPrimaryDisplay(); }
}

function stageBounds() {
  const area = displayUnderCursor().workArea;
  return {
    width: STAGE.width,
    height: STAGE.height,
    x: area.x + area.width - STAGE.width - STAGE.margin,
    y: area.y + area.height - STAGE.height - STAGE.margin,
  };
}

function statePayload() {
  return {
    mode,
    side,
    current,
    history: history.slice(0, HISTORY_LIMIT),
    settings: {
      scale: settings.scale,
      owlColor: settings.owlColor,
      owlShade: settings.owlShade,
      sound: settings.sound,
      volume: settings.volume,
      flutter: settings.flutter,
      muteUntil: settings.muteUntil,
    },
    muted: Number(settings.muteUntil) > Date.now(),
    hotkeyRegistered,
    language,
    strings: {
      appName: t('app.name'),
      history: t('ui.history'),
      historyAria: t('ui.historyAria'),
      collapse: t('ui.collapse'),
      empty: t('ui.empty'),
      owlTip: t('ui.owlTip'),
      fallbacks: {
        approval: t('letter.approval.title'),
        job: t('letter.job.title'),
        'job-error': t('letter.error.title'),
        schedule: t('letter.schedule.title'),
        alarm: t('letter.alarm.title'),
      },
    },
    now: Date.now(),
  };
}

function pushState() {
  if (!win || !rendererReady) return;
  win.webContents.send('owl:state', statePayload());
  note('state ' + mode + ' history=' + history.length);
  if (SHOT_FILE) {
    setTimeout(() => {
      try {
        win.webContents.capturePage().then((image) => {
          fs.writeFileSync(SHOT_FILE, image.toPNG());
          note('screenshot saved ' + image.getSize().width + 'x' + image.getSize().height);
        }).catch((error) => note('screenshot failed: ' + (error && error.message)));
      } catch (error) { note('screenshot threw: ' + (error && error.message)); }
    }, 900);
  }
}

function setMode(next, reason) {
  note('setMode ' + next + ' from ' + (reason || 'unknown'));
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  mode = next;
  pushState();
}

function showItem(item) {
  current = item;
  mode = 'expanded';
  pushState();
  const ttl = item.kind === 'alarm' ? 0 : (item.kind === 'job-error' ? 12000 : 8000);
  if (idleTimer) clearTimeout(idleTimer);
  if (ttl > 0) idleTimer = setTimeout(() => setMode('mini', 'ttl'), ttl);
}

function enqueue(msg) {
  const item = {
    id: msg.id || String(Date.now()) + '-' + Math.random().toString(36).slice(2, 7),
    kind: String(msg.kind || 'info'),
    title: String(msg.title || ''),
    body: String(msg.body || ''),
    project: String(msg.project || '').slice(0, 60),
    sessionName: String(msg.sessionName || '').slice(0, 100),
    sessionId: msg.sessionId ? String(msg.sessionId) : null,
    at: Date.now(),
  };
  note('notify ' + item.kind + ' ' + item.title);
  history.unshift(item);
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
  saveHistory();
  // В тихий час письмо копится в истории, но не всплывает: будильник сильнее тишины.
  if (isMuted() && item.kind !== 'alarm') {
    note('muted, letter waits in history');
    pushState();
    return;
  }
  const shown = mode !== 'history';
  if (shown) showItem(item);
  else pushState();
  deliver(item, shown && item.kind === 'alarm' ? 3 : 1);
}

/**
 * Доставка: взмах крыльев и звук. Главный процесс решает, звучать ли и махать
 * ли, но событие шлёт всегда — иначе выключенный звук отменял бы анимацию.
 * Для тревоги повторяем сигнал, пока письмо не закрыли.
 */
function deliver(item, repeat) {
  if (!win || win.isDestroyed() || !rendererReady) return;
  const volume = clampVolume(settings.volume, 0);
  const sound = settings.sound && volume > 0;
  const flutter = settings.flutter !== false;
  const repeats = Math.max(1, Math.min(3, Number(repeat) || 1));
  win.webContents.send('owl:deliver', { kind: item.kind, volume, repeat: repeats, sound, flutter });
  note('deliver ' + item.kind + ' sound=' + sound + ' flutter=' + flutter + ' repeat=' + repeats);
}

function focusDsh() {
  try {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(DIR, 'focus-dsh.ps1')],
      { windowsHide: true, timeout: 5000 },
      (error, stdout) => note('focus: ' + (error ? 'failed ' + error.message : String(stdout).trim())));
  } catch (error) {
    note('focus threw: ' + (error && error.message));
  }
}

function recordClick(item) {
  const record = {
    kind: item ? item.kind : 'info',
    title: item ? item.title : '',
    sessionId: item ? item.sessionId : null,
    at: new Date().toISOString(),
  };
  note('clicked ' + record.kind + ' ' + (record.sessionId || ''));
  if (CLICK_FILE) {
    try { fs.writeFileSync(CLICK_FILE, JSON.stringify(record, null, 2)); } catch (error) { note('click file failed: ' + (error && error.message)); }
  }
  focusDsh();
}

function onOwlClick() {
  if (mode === 'expanded') setMode('mini', 'owl-click');
  else if (mode === 'mini') setMode('history', 'owl-click');
  else setMode('mini', 'owl-click');
}

/** «Показать сову»: окно всегда на месте, но может утонуть под чужим fullscreen. */
function showOwl() {
  if (!win || win.isDestroyed()) return;
  win.showInactive();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
  setMode(current ? 'expanded' : 'history', 'show');
}

function isMuted() {
  return Number(settings.muteUntil) > Date.now();
}

/** «Тишина на час»: письма копятся в истории, но не всплывают. Повторный вызов снимает. */
function toggleMute(minutes = 60) {
  settings.muteUntil = isMuted() ? 0 : Date.now() + Math.max(1, minutes) * 60000;
  persistSettings();
  pushState();
  broadcastSettings();
  note('mute ' + (settings.muteUntil ? new Date(settings.muteUntil).toISOString() : 'off'));
  return settings.muteUntil;
}

function applyHotkey() {
  try { globalShortcut.unregisterAll(); } catch (e) { /* nothing registered */ }
  const accelerator = settings.hotkey;
  try {
    hotkeyRegistered = globalShortcut.register(accelerator, () => {
      note('hotkey ' + accelerator);
      onOwlClick();
    }) === true;
    note('hotkey ' + accelerator + ' registered=' + hotkeyRegistered);
  } catch (error) {
    hotkeyRegistered = false;
    note('hotkey ' + accelerator + ' failed: ' + (error && error.message));
  }
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return settingsWin;
  }
  settingsWin = new BrowserWindow({
    width: 500,
    height: 780,
    title: t('settings.title'),
    resizable: true,
    minimizable: true,
    maximizable: false,
    skipTaskbar: false,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(DIR, 'preload.js'),
    },
  });
  settingsWin.loadFile(path.join(DIR, 'settings.html'));
  settingsWin.webContents.on('before-input-event', (event, input) => {
    if (!capturing || input.type !== 'keyDown') return;
    event.preventDefault();
    if (input.key === 'Escape') {
      capturing = false;
      applyHotkey();
      settingsWin.webContents.send('settings:cancel-record');
      note('hotkey capture cancelled');
      return;
    }
    const accelerator = acceleratorFromInput(input);
    if (!accelerator) return;
    capturing = false;
    // В силу вступает только после «Сохранить»: до этого работает прежняя комбинация,
    // иначе «Отмена» оставляла бы новую клавишу активной.
    applyHotkey();
    settingsWin.webContents.send('settings:captured', accelerator);
    note('hotkey captured ' + accelerator);
  });
  settingsWin.once('ready-to-show', () => { settingsWin.show(); settingsWin.focus(); });
  settingsWin.webContents.on('console-message', (_e, level, message) => note('settings console[' + level + '] ' + message));
  settingsWin.on('closed', () => {
    settingsWin = null;
    // Закрыли окно во время записи — вернуть глобальную клавишу, иначе она останется снятой.
    if (capturing) {
      capturing = false;
      applyHotkey();
      note('hotkey restored after settings closed');
    }
  });
  note('settings window opened');
  return settingsWin;
}

function menuItems() {
  return [
    { id: 'show', label: t('menu.show') },
    { id: 'mute', label: isMuted() ? t('menu.unmute') : t('menu.mute') },
    { id: 'settings', label: t('menu.settings') },
    { type: 'separator' },
    { id: 'quit', label: t('menu.quit'), danger: true },
  ];
}

function menuHeight(items) {
  let height = 8;
  for (const item of items) height += item.type === 'separator' ? 9 : 40;
  return height;
}

function closeMenu() {
  if (menuWin && !menuWin.isDestroyed()) menuWin.close();
  menuWin = null;
}

function openMenu() {
  if (menuWin && !menuWin.isDestroyed()) return menuWin;
  const point = screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const width = 200;
  const items = menuItems();
  const height = menuHeight(items);
  const x = Math.min(Math.max(point.x - 8, area.x), area.x + area.width - width - 4);
  const y = Math.min(Math.max(point.y - 8, area.y), area.y + area.height - height - 4);

  menuWin = new BrowserWindow({
    width,
    height,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    hasShadow: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(DIR, 'preload.js'),
    },
  });
  menuWin.setAlwaysOnTop(true, 'screen-saver');
  menuWin.loadFile(path.join(DIR, 'menu.html'));
  menuWin.webContents.on('did-finish-load', () => {
    if (menuWin && !menuWin.isDestroyed()) menuWin.webContents.send('menu:items', items);
  });
  menuWin.once('ready-to-show', () => menuWin.show());
  menuWin.on('blur', () => closeMenu());
  menuWin.on('closed', () => { menuWin = null; });
  note('context menu opened');
  return menuWin;
}

ipcMain.on('menu:close', () => closeMenu());
ipcMain.on('menu:select', (_event, id) => {
  closeMenu();
  if (id === 'show') showOwl();
  else if (id === 'mute') toggleMute(60);
  else if (id === 'settings') openSettings();
  else if (id === 'quit') { note('quit from menu'); app.quit(); }
});

function showContextMenu() {
  openMenu();
}

ipcMain.on('owl:clicked', () => onOwlClick());
ipcMain.on('owl:context', () => showContextMenu());

ipcMain.on('owl:row', (_event, id) => {
  const item = history.find((entry) => entry.id === id);
  if (!item) return;
  recordClick(item);
  setMode('mini', 'row');
});

ipcMain.on('owl:collapse', () => setMode('mini', 'collapse-button'));

// Приём мыши переключает опрос курсора (startHoverPoll): страница за это больше
// не отвечает, иначе первый клик после быстрого наведения уходил в окно под совой.

// Быстрый путь: страница замечает курсор над совой раньше, чем тик опроса.
// Пока опрос остаётся основным (он видит курсор и вне окна), этот сигнал
// только снимает «прозрачность» немедленно и не включает её обратно.
ipcMain.on('owl:hover', (_event, over) => {
  if (!win || win.isDestroyed() || dragState) return;
  if (!over) return;
  if (interactive) return;
  interactive = true;
  win.setIgnoreMouseEvents(false);
});

ipcMain.on('owl:rendered', (_event, id) => note('renderer painted ' + id));
ipcMain.on('owl:error', (_event, message) => note('renderer error ' + message));

ipcMain.handle('settings:get', () => settingsForUi());
ipcMain.handle('settings:strings', (_event, value) => {
  const code = resolveLanguage(value);
  return { language: code, strings: loadMessages(code) };
});
ipcMain.handle('settings:save', (_event, next) => { saveSettings(next || {}); return settingsForUi(); });
ipcMain.on('settings:close', () => { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close(); });

// Пока пользователь записывает комбинацию, глобальная клавиша должна молчать:
// иначе система перехватывает её до окна и поле остаётся пустым.
// Запись комбинации ведёт главный процесс: before-input-event приходит до DOM,
// не зависит от фокуса на поле и работает, пока глобальная клавиша снята.
let capturing = false;

function acceleratorFromInput(input) {
  const key = String(input.key || '');
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS'].includes(key)) return null;
  const parts = [];
  if (input.control) parts.push('Control');
  if (input.alt) parts.push('Alt');
  if (input.shift) parts.push('Shift');
  if (input.meta) parts.push('Super');

  let name = key;
  const map = {
    ' ': 'Space', Escape: 'Esc', Enter: 'Return', ArrowUp: 'Up', ArrowDown: 'Down',
    ArrowLeft: 'Left', ArrowRight: 'Right', Tab: 'Tab', Backspace: 'Backspace',
    Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp',
    PageDown: 'PageDown', '+': 'Plus', '-': 'Minus', ',': 'Comma', '.': 'Period',
    '/': 'Slash', ';': 'Semicolon', "'": 'Quote', '[': 'BracketLeft', ']': 'BracketRight',
    '\\': 'Backslash', '`': 'Backquote',
  };
  if (map[name]) name = map[name];
  else if (/^F\d{1,2}$/.test(name)) name = name;
  else if (/^[a-z]$/i.test(name)) name = name.toUpperCase();
  else if (/^[0-9]$/.test(name)) name = name;
  else return null;

  const isFunctionKey = /^F\d{1,2}$/.test(name);
  if (parts.length === 0 && !isFunctionKey) return null;
  parts.push(name);
  return parts.join('+');
}

ipcMain.on('settings:record-start', () => {
  capturing = true;
  try { globalShortcut.unregisterAll(); } catch (e) { /* nothing registered */ }
  note('hotkey capture started');
});

ipcMain.on('settings:record-stop', () => {
  if (!capturing) return;
  capturing = false;
  applyHotkey();
  note('hotkey capture stopped');
});

// --- перетаскивание ---------------------------------------------------------
// Курсор опрашивается из главного процесса: так окно можно увести за свои
// границы, не теряя событий мыши. Позиция догоняется с коэффициентом 0.45 —
// это и есть сглаживание: сова чуть отстаёт от курсора, без рывков.
function dragEase() {
  return Math.min(1, Math.max(0.1, Number(settings.smoothing) || 0.45));
}

function stopDragLoop() {
  if (dragTimer) { clearInterval(dragTimer); dragTimer = null; }
}

/**
 * Позиция окна для курсора. Ограничиваем не окно, а центр совы: иначе окно
 * упирается в край рабочей области и сова не доезжает до противоположной
 * стороны экрана (её «барьер» — это край окна, а не экрана).
 */
function dragTargetFor(cursor) {
  const area = screen.getDisplayNearestPoint(cursor).workArea;
  const px = owlPixels();
  const insetX = side === 'right' ? STAGE.width - 10 - px / 2 : 10 + px / 2;
  const insetY = STAGE.height - 10 - px / 2;

  const rawCenterX = cursor.x - dragState.grabDx + insetX;
  const rawCenterY = cursor.y - dragState.grabDy + insetY;
  const centerX = clamp(rawCenterX, area.x + px / 2, area.x + area.width - px / 2);
  const centerY = clamp(rawCenterY, area.y + px / 2, area.y + area.height - px / 2);

  return {
    x: Math.round(cursor.x - dragState.grabDx + (centerX - rawCenterX)),
    y: Math.round(cursor.y - dragState.grabDy + (centerY - rawCenterY)),
  };
}

/**
 * Попадание в интерактивные зоны считает главный процесс, а не страница.
 * Раньше страница присылала hover по mousemove, и первый клик после быстрого
 * наведения успевал уйти в окно под совой, пока IPC ещё не включил приём мыши.
 * Опрос курсора убирает эту гонку: задержка — один кадр.
 */
function hitTest(cursor) {
  if (!win || win.isDestroyed()) return false;
  const bounds = win.getBounds();
  const px = owlPixels();
  const pad = 16;
  const owl = side === 'right'
    ? { x: bounds.x + STAGE.width - 10 - px, y: bounds.y + STAGE.height - 10 - px, w: px, h: px }
    : { x: bounds.x + 10, y: bounds.y + STAGE.height - 10 - px, w: px, h: px };
  if (cursor.x >= owl.x - pad && cursor.x <= owl.x + owl.w + pad &&
      cursor.y >= owl.y - pad && cursor.y <= owl.y + owl.h + pad) return true;

  if (mode === 'history') {
    const inset = 96 * (Number(settings.scale) || 1) + 20;
    const left = side === 'right' ? bounds.x + 10 : bounds.x + inset;
    const width = STAGE.width - inset - 10;
    if (cursor.x >= left && cursor.x <= left + width &&
        cursor.y >= bounds.y + 10 && cursor.y <= bounds.y + STAGE.height - 10) return true;
  }
  return false;
}

function startHoverPoll() {
  if (hoverTimer) return;
  hoverTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (dragState) {
      // Страховка: если перенос «завис» (нет ни движения, ни отпускания),
      // снимаем его, иначе опрос навсегда перестанет включать приём мыши.
      if (Date.now() - (dragState.lastSeen || Date.now()) > 6000) {
        note('drag watchdog: cancelled stale drag');
        if (dragState.originX !== undefined) {
          win.setBounds({ x: dragState.originX, y: dragState.originY, width: STAGE.width, height: STAGE.height }, false);
        }
        dragState = null;
        stopDragLoop();
      }
      return;
    }
    const over = hitTest(screen.getCursorScreenPoint());
    if (over === interactive) return;
    interactive = over;
    win.setIgnoreMouseEvents(!over, { forward: true });
  }, 8);
}

function startDragLoop() {
  if (dragTimer) return;
  dragTimer = setInterval(() => {
    if (!dragState || !win || win.isDestroyed()) { stopDragLoop(); return; }
    dragState.lastSeen = Date.now();
    const bounds = win.getBounds();
    let targetX = dragState.targetX;
    let targetY = dragState.targetY;

    if (dragState.phase === 'follow') {
      const point = dragTargetFor(screen.getCursorScreenPoint());
      targetX = point.x;
      targetY = point.y;
      dragState.targetX = targetX;
      dragState.targetY = targetY;
    }
    const nextX = Math.round(bounds.x + (targetX - bounds.x) * dragEase());
    const nextY = Math.round(bounds.y + (targetY - bounds.y) * dragEase());
    win.setBounds({ x: nextX, y: nextY, width: STAGE.width, height: STAGE.height }, false);

    if (dragState.phase === 'snap' && Math.abs(targetX - nextX) <= 1 && Math.abs(targetY - nextY) <= 1) {
      win.setBounds({ x: targetX, y: targetY, width: STAGE.width, height: STAGE.height }, false);
      dragState = null;
      stopDragLoop();
      win.setIgnoreMouseEvents(true, { forward: true });
      interactive = false;
      note('drag snapped to ' + side);
    }
  }, 16);
}

ipcMain.on('owl:drag-start', (_event, point) => {
  if (!win || !point) return;
  const bounds = win.getBounds();
  dragState = {
    phase: 'follow',
    grabDx: point.x - bounds.x,
    grabDy: point.y - bounds.y,
    targetX: bounds.x,
    targetY: bounds.y,
    originX: bounds.x,
    originY: bounds.y,
    lastSeen: Date.now(),
  };
  interactive = true;
  win.setIgnoreMouseEvents(false);
  startDragLoop();
  note('drag start side=' + side);
});

// Смещение меньше допуска: это был клик. Возвращаем окно на место, без прилипания.
ipcMain.on('owl:drag-cancel', () => {
  if (!dragState || !win) return;
  const originX = dragState.originX;
  const originY = dragState.originY;
  dragState = null;
  stopDragLoop();
  win.setBounds({ x: originX, y: originY, width: STAGE.width, height: STAGE.height }, false);
  note('drag cancelled (click)');
});

ipcMain.on('owl:drag-end', () => {
  if (!dragState || !win) return;
  // Прилипаем к краю того дисплея, где сейчас сова, а не всегда основного.
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  const bounds = win.getBounds();
  const center = owlCenterX(bounds);
  const desired = center >= area.x + area.width / 2 ? 'right' : 'left';

  if (desired !== side) {
    // Меняем сторону и сразу компенсируем сдвиг окна, чтобы сова не прыгнула.
    const px = owlPixels();
    const shift = STAGE.width - 20 - px;
    const nextX = side === 'right' ? bounds.x + shift : bounds.x - shift;
    side = desired;
    win.setBounds({ x: nextX, y: bounds.y, width: STAGE.width, height: STAGE.height }, false);
    pushState();
  }

  const targetX = side === 'right' ? area.x + area.width - STAGE.width : area.x;
  const targetY = clamp(win.getBounds().y, area.y, area.y + area.height - STAGE.height);
  dragState.phase = 'snap';
  dragState.targetX = targetX;
  dragState.targetY = targetY;
  note('drag end -> ' + side + ' x=' + targetX + ' y=' + targetY);
});

function startBridge() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.headers['x-owl-token'] !== TOKEN) {
      res.writeHead(403).end('forbidden');
      return;
    }

    // Отладочные маршруты — не API: без OWL_DEBUG их для внешнего мира не существует.
    if (!DEBUG && req.url.startsWith('/debug/')) {
      res.writeHead(404).end('not found');
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/click') {
      onOwlClick();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode, history: history.length }));
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/menu') {
      openMenu();
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/menu-shot') {
      if (menuWin && !menuWin.isDestroyed()) {
        menuWin.webContents.capturePage().then((image) => {
          if (SHOT_FILE) fs.writeFileSync(SHOT_FILE.replace(/\.png$/, '-menu.png'), image.toPNG());
          res.writeHead(204).end();
        }).catch(() => res.writeHead(500).end('capture failed'));
      } else {
        res.writeHead(409).end('no menu');
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/settings') {
      const settingsWindow = openSettings();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ opened: !!settingsWindow }));
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/capture') {
      openSettings();
      capturing = true;
      try { globalShortcut.unregisterAll(); } catch (e) { /* nothing registered */ }
      if (settingsWin && !settingsWin.isDestroyed()) settingsWin.focus();
      note('hotkey capture started (debug)');
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/inject-key') {
      if (settingsWin && !settingsWin.isDestroyed()) {
        settingsWin.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control', 'shift'] });
        settingsWin.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control', 'shift'] });
      }
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url.startsWith('/debug/drag-follow')) {
      // Проверка реальной математики следования без живого курсора.
      const url = new URL(req.url, 'http://127.0.0.1');
      const x = Number(url.searchParams.get('x'));
      const y = Number(url.searchParams.get('y'));
      if (dragState) {
        const point = dragTargetFor({ x, y });
        dragState.phase = 'manual';
        dragState.targetX = point.x;
        dragState.targetY = point.y;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ window: point, owlCenter: { x: point.x + (side === 'right' ? STAGE.width - 10 - owlPixels() / 2 : 10 + owlPixels() / 2), y: point.y + STAGE.height - 10 - owlPixels() / 2 } }));
        return;
      }
      res.writeHead(409).end('no drag');
      return;
    }

    if (req.method === 'POST' && req.url.startsWith('/debug/drag-to')) {
      // Тестовый ход: без реального курсора — задаём цель окна напрямую.
      const url = new URL(req.url, 'http://127.0.0.1');
      const x = Number(url.searchParams.get('x'));
      const y = Number(url.searchParams.get('y'));
      if (!dragState) {
        const bounds = win.getBounds();
        dragState = { phase: 'manual', grabDx: 0, grabDy: 0, targetX: bounds.x, targetY: bounds.y };
        startDragLoop();
      }
      dragState.phase = 'manual';
      dragState.targetX = x;
      dragState.targetY = y;
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/drag-start') {
      if (win) {
        const bounds = win.getBounds();
        const px = owlPixels();
        const cx = owlCenterX(bounds);
        const cy = bounds.y + STAGE.height - 10 - px / 2;
        dragState = { phase: 'manual', grabDx: cx - bounds.x, grabDy: cy - bounds.y, targetX: bounds.x, targetY: bounds.y, originX: bounds.x, originY: bounds.y };
        startDragLoop();
        note('drag start (debug) side=' + side + ' owlCenter=' + Math.round(cx) + ',' + Math.round(cy));
      }
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/drag-end') {
      const area = screen.getPrimaryDisplay().workArea;
      if (dragState && win) {
        const bounds = win.getBounds();
        const center = owlCenterX(bounds);
        const desired = center >= area.x + area.width / 2 ? 'right' : 'left';
        if (desired !== side) {
          const px = owlPixels();
          const shift = STAGE.width - 20 - px;
          const nextX = side === 'right' ? bounds.x + shift : bounds.x - shift;
          side = desired;
          win.setBounds({ x: nextX, y: bounds.y, width: STAGE.width, height: STAGE.height }, false);
          pushState();
        }
        const targetX = side === 'right' ? area.x + area.width - STAGE.width : area.x;
        const targetY = clamp(win.getBounds().y, area.y, area.y + area.height - STAGE.height);
        dragState.phase = 'snap';
        dragState.targetX = targetX;
        dragState.targetY = targetY;
        note('drag end (debug) -> ' + side + ' x=' + targetX + ' y=' + targetY);
      }
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/settings-save') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 64 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          saveSettings(JSON.parse(body || '{}'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(settings));
        } catch (error) {
          res.writeHead(400).end('bad json');
        }
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/settings-shot') {
      if (settingsWin && !settingsWin.isDestroyed()) {
        settingsWin.webContents.capturePage().then((image) => {
          if (SHOT_FILE) fs.writeFileSync(SHOT_FILE.replace(/\.png$/, '-settings.png'), image.toPNG());
          res.writeHead(204).end();
        }).catch(() => res.writeHead(500).end('capture failed'));
      } else {
        res.writeHead(409).end('no settings window');
      }
      return;
    }

    // Публичные команды: то же, что делают клик, горячая клавиша и меню.
    // Их использует owl.ps1, чтобы питомцем можно было управлять из консоли.
    if (req.method === 'POST' && req.url === '/click') {
      onOwlClick();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode }));
      return;
    }

    if (req.method === 'POST' && req.url.startsWith('/mode')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const value = String(url.searchParams.get('value') || '');
      if (!['mini', 'expanded', 'history'].includes(value)) {
        res.writeHead(400).end('value must be mini, expanded or history');
        return;
      }
      setMode(value, 'http');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode }));
      return;
    }

    if (req.method === 'POST' && req.url === '/show') {
      showOwl();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode, shown: !!(win && win.isVisible()) }));
      return;
    }

    if (req.method === 'POST' && req.url.startsWith('/mute')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const minutes = Number(url.searchParams.get('minutes'));
      let muteUntil;
      if (minutes === 0) {
        settings.muteUntil = 0;
        persistSettings();
        pushState();
        broadcastSettings();
        muteUntil = 0;
        note('mute off');
      } else {
        muteUntil = toggleMute(Number.isFinite(minutes) && minutes > 0 ? minutes : 60);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ muteUntil, muted: isMuted() }));
      return;
    }

    if (req.method === 'POST' && req.url === '/menu') {
      openMenu();
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/settings') {
      openSettings();
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && req.url === '/quit') {
      note('quit from http');
      res.writeHead(204).end();
      setTimeout(() => app.quit(), 50);
      return;
    }

    if (req.method === 'POST' && req.url === '/notify') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 256 * 1024) req.destroy();
      });
      req.on('end', () => {
        try {
          enqueue(JSON.parse(body));
          res.writeHead(204).end();
        } catch (e) {
          res.writeHead(400).end('bad json');
        }
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/debug/synthetic-click') {
      // Прогоняет весь путь клика через DOM: mousedown → mouseup → click.
      if (win && !win.isDestroyed()) {
        const px = owlPixels();
        const x = side === 'right' ? STAGE.width - 10 - px / 2 : 10 + px / 2;
        const y = STAGE.height - 10 - px / 2;
        win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        setTimeout(() => {
          if (win && !win.isDestroyed()) {
            win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          }
        }, 60);
      }
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/debug/hit')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const x = Number(url.searchParams.get('x'));
      const y = Number(url.searchParams.get('y'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hit: hitTest({ x, y }), bounds: win ? win.getBounds() : null, side, mode, px: owlPixels(), interactive }));
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, mode, side, interactive, muted: isMuted(), debug: DEBUG, hotkeyRegistered, history: history.length, settings: settingsForUi() }));
      return;
    }

    res.writeHead(404).end('not found');
  });
  server.on('error', (error) => note('bridge error: ' + (error && error.message)));
  // Keep-alive соединения не должны задерживать выход: закрываем их сами.
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    note('bridge listening ' + port);
    if (STATE_FILE) {
      try {
        fs.writeFileSync(STATE_FILE, JSON.stringify({ port, token: TOKEN, pid: process.pid, startedAt: Date.now() }));
      } catch (e) {
        note('state write failed: ' + (e && e.message));
      }
    }
  });
  app.on('will-quit', () => {
    try { if (STATE_FILE) fs.unlinkSync(STATE_FILE); } catch (e) { /* gone */ }
    // Сначала рвём keep-alive, потом закрываем сервер: иначе close() ждёт простоя
    // соединений и «Выход» выглядит зависшим.
    for (const socket of sockets) { try { socket.destroy(); } catch (e) { /* gone */ } }
    sockets.clear();
    try { server.close(); } catch (e) { /* gone */ }
  });
}

function createWindow() {
  win = new BrowserWindow({
    ...stageBounds(),
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      preload: path.join(DIR, 'preload.js'),
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(DIR, 'index.html'));
  note('window created ' + JSON.stringify(win.getBounds()) +
    ' displayScale=' + screen.getDisplayMatching(win.getBounds()).scaleFactor +
    ' zoom=' + win.webContents.getZoomFactor());

  win.webContents.on('did-finish-load', () => {
    rendererReady = true;
    note('did-finish-load history=' + history.length);
    pushState();
  });
  win.webContents.on('console-message', (_e, level, message) => note('console[' + level + '] ' + message));
  win.webContents.on('did-fail-load', (_e, code, desc) => note('did-fail-load ' + code + ' ' + desc));
  win.webContents.on('render-process-gone', (_e, details) => { rendererReady = false; note('render-gone ' + JSON.stringify(details)); });
  win.once('ready-to-show', () => {
    note('ready-to-show');
    win.showInactive();
    note('shown visible=' + win.isVisible() + ' always=' + win.isAlwaysOnTop() + ' bounds=' + JSON.stringify(win.getBounds()));
  });
  win.on('closed', () => { win = null; });
}

// Замка единственного экземпляра здесь намеренно нет: переживший перезапуск процесс
// держал бы его и новый оверлей молча выходил бы, а уведомления уходили в невидимое
// окно. Единственность обеспечивает плагин: он проверяет живость через GET /health
// и только потом поднимает новое окно. Плюс у каждого профиля DSH свой state-файл,
// поэтому два профиля не отбирают окно друг у друга.

app.whenReady().then(() => {
  note('ready debug=' + DEBUG);
  loadSettings();
  applyLanguage(settings.language);
  loadHistory();
  createWindow();
  startBridge();
  applyHotkey();
  startHoverPoll();
  app.on('will-quit', () => {
    try { globalShortcut.unregisterAll(); } catch (e) { /* gone */ }
  });
});

app.on('window-all-closed', () => app.quit());
