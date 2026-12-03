/**
 * Хост-половина питомца: слушает журнал сессий и показывает уведомления совой.
 *
 * Почему журнал, а не перехват запросов: `approval/request` — waterfall, и слушатель,
 * который не вызвал `next()`, забирает подтверждение у настоящего ответчика. Журнальные
 * события (`approval/asked`, `job/settled`, `user/message` с `source.kind === 'schedule'`,
 * `goal/change`) безопасны: их читают, а не перехватывают.
 *
 * Окно поверх всех окон создаёт отдельный процесс Electron: хост-плагин живёт в Node-процессе
 * десктопного приложения и `BrowserWindow` ему недоступен. Мост — локальный HTTP на 127.0.0.1
 * с одноразовым токеном: stdin у Electron на Windows закрывается сразу после старта.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
// У каждого профиля DSH своя сова: иначе два запущенных экземпляра перезаписывают
// state друг друга, и письма уходят в чужое окно. Настройки при этом общие.
const PROFILE = String(process.env.DSH_PROFILE || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
const SUFFIX = PROFILE ? '.' + PROFILE : '';
const LOG_FILE = path.join(DSH_HOME, 'pet-owl.log');
const STATE_FILE = path.join(DSH_HOME, `pet-owl${SUFFIX}.state.json`);
const HISTORY_FILE = path.join(DSH_HOME, `pet-owl${SUFFIX}-history.json`);
// Один и тот же файл читает и пишет окно настроек; хост читает из него настройки писем.
const SETTINGS_FILE = path.join(DSH_HOME, 'pet-owl-settings.json');
// Отметка «про Electron уже сказали»: сообщение показывается один раз на установку.
const ELECTRON_MARKER = path.join(DSH_HOME, 'pet-owl-electron-missing.txt');
const LOG_LIMIT = 1024 * 1024;
const I18N_DIR = path.join(HERE, 'i18n');
const dictionaries = new Map();

const DEFAULTS = {
  enabled: true,
  // Сова стартует вместе с DSH, а не на первое письмо. Выключатель — в окне настроек.
  startWithDsh: true,
  types: { approval: true, job: true, schedule: true, goal: true },
  quietHours: { from: '', to: '' },
  minGapMs: 10000,
  electronPath: '',
  showReasons: true,
  hotkey: 'CommandOrControl+Alt+O',
  debug: false,
  language: 'auto',
};

/** 'ru' | 'en' | 'zh-CN' для значения настройки; '' — если язык не распознан. */
function normalizeLanguage(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  if (text.startsWith('zh')) return 'zh-CN';
  if (text.startsWith('en')) return 'en';
  if (text.startsWith('ru')) return 'ru';
  return '';
}

/** Язык системы: Windows отдаёт locale через Intl, без зависимостей. */
function systemLanguage() {
  let locale = '';
  try { locale = Intl.DateTimeFormat().resolvedOptions().locale || ''; } catch { /* без Intl — русский */ }
  return normalizeLanguage(locale) || 'ru';
}

function resolveLanguage(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text || text === 'auto') return systemLanguage();
  return normalizeLanguage(text) || systemLanguage();
}

function messagesFor(code) {
  if (dictionaries.has(code)) return dictionaries.get(code);
  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(I18N_DIR, code + '.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch { /* словаря нет — останутся ключи и русский запасной */ }
  if (Object.keys(data).length === 0 && code !== 'ru') data = messagesFor('ru');
  dictionaries.set(code, data);
  return data;
}

function tr(code, key, params = {}) {
  const template = messagesFor(code)[key] ?? messagesFor('ru')[key] ?? key;
  return String(template).replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])));
}

let logBytes = 0;
try { logBytes = fs.statSync(LOG_FILE).size; } catch { /* первый запуск */ }

/** Лог не должен расти вечно: после 1 МБ уходит в pet-owl.log.1, старый бэкап заменяется. */
function rotateLog() {
  if (logBytes < LOG_LIMIT) return;
  try {
    const backup = LOG_FILE + '.1';
    try { fs.unlinkSync(backup); } catch { /* бэкапа ещё нет */ }
    fs.renameSync(LOG_FILE, backup);
  } catch { /* диагностика не должна ломать хост */ }
  logBytes = 0;
}

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  rotateLog();
  try { fs.appendFileSync(LOG_FILE, line + '\n'); logBytes += Buffer.byteLength(line) + 1; } catch { /* diagnostics must never break the host */ }
  console.log('[pet-owl]', line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseClock(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function inQuietHours(quiet, now = new Date()) {
  const from = parseClock(quiet?.from);
  const to = parseClock(quiet?.to);
  if (from === null || to === null || from === to) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

function findElectron(cfg) {
  const candidates = [
    cfg.electronPath,
    process.env.OWL_ELECTRON,
    process.env.ELECTRON_BINARY,
    path.join(DSH_HOME, 'electron', 'electron.exe'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'electron', 'electron.exe') : '',
    path.join(HERE, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe'),
  ].filter((p) => typeof p === 'string' && p.trim());
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* keep looking */ }
  }
  return null;
}

function readStoredSettings() {
  try {
    const stored = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return stored && typeof stored === 'object' ? stored : {};
  } catch {
    return {};
  }
}

/** Язык писем: выбор из окна настроек сильнее конфига, 'auto' — язык системы. */
function currentLanguage() {
  return resolveLanguage(readStoredSettings().language);
}

/**
 * Без второго Electron окна нет, и молчать об этом нельзя: пользователь только что
 * поставил плагин и ждёт сову. Показываем окно один раз на установку и оставляем
 * отметку, чтобы при каждом старте DSH это не всплывало снова.
 */
function showElectronHelp() {
  if (process.env.OWL_SILENT === '1') return;
  if (fs.existsSync(ELECTRON_MARKER)) return;
  try { fs.writeFileSync(ELECTRON_MARKER, new Date().toISOString()); } catch { /* отметка не критична */ }
  const script = path.join(HERE, 'setup-electron.ps1');
  const text = [
    'Сове нужно окно поверх всех окон, а для него — отдельный Electron.',
    '',
    'Запустите в PowerShell:',
    `powershell -ExecutionPolicy Bypass -File "${script}"`,
    '',
    'Или укажите путь к electron.exe в настройках плагина (electronPath).',
    `Подробности: ${LOG_FILE}`,
  ].join('\r\n');
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show($env:OWL_MSG, 'Сова', 'OK', 'Warning') | Out-Null",
    ], { stdio: 'ignore', windowsHide: true, env: { ...process.env, OWL_MSG: text } });
    child.on('error', (error) => log('cannot show Electron help:', error?.message || error));
    child.unref();
  } catch (error) {
    log('cannot show Electron help:', error?.message || error);
  }
}

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (state && state.port && state.token) return state;
  } catch { /* absent or half-written */ }
  return null;
}

/**
 * Выбор пользователя в окне настроек главнее конфига: файл читается на старте плагина,
 * и только его отсутствие оставляет значение из `config.startWithDsh`.
 */
function wantsAutostart(cfg) {
  try {
    const stored = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (stored && typeof stored.startWithDsh === 'boolean') return stored.startWithDsh;
  } catch { /* настроек ещё нет */ }
  return cfg.startWithDsh !== false;
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Живость окна надёжнее проверять по HTTP: Electron может переиспользовать pid. */
function health(state) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: state.port, path: '/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function firstText(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content.filter((part) => part && part.type === 'text').map((part) => part.text || '').join(' ').trim();
}

function clip(text, max = 60) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

export function apply(ctx, config = {}) {
  const cfg = {
    ...DEFAULTS,
    ...config,
    types: { ...DEFAULTS.types, ...(config.types || {}) },
    quietHours: { ...DEFAULTS.quietHours, ...(config.quietHours || {}) },
  };
  if (!cfg.enabled) {
    log('disabled by config');
    return;
  }

  const startedAt = Date.now();
  const seen = new Set();
  const seenTypes = new Set();
  let child = null;
  let spawnFailures = 0;
  let lastShownAt = 0;
  let reportedMissingElectron = false;
  // Имена сессий для сборок без сервиса заголовков: событие session/title приходит
  // в журнал и на реплее, поэтому карта переживает перезагрузку плагина.
  const titles = new Map();

  /**
   * Настройки писем живут в том же файле, что и настройки окна. Их можно менять
   * из окна настроек, поэтому значения читаются перед каждым письмом, а конфиг
   * плагина остаётся значением по умолчанию.
   */
  function effectiveLimits() {
    const stored = readStoredSettings();
    const types = { ...cfg.types };
    if (stored.types && typeof stored.types === 'object') {
      for (const key of Object.keys(types)) {
        if (typeof stored.types[key] === 'boolean') types[key] = stored.types[key];
      }
    }
    const quiet = { from: cfg.quietHours.from, to: cfg.quietHours.to };
    if (stored.quietHours && typeof stored.quietHours === 'object') {
      if (typeof stored.quietHours.from === 'string') quiet.from = stored.quietHours.from;
      if (typeof stored.quietHours.to === 'string') quiet.to = stored.quietHours.to;
    }
    const gap = Number(stored.minGapMs);
    return {
      types,
      quiet,
      minGapMs: Number.isFinite(gap) ? Math.max(0, Math.round(gap)) : cfg.minGapMs,
      muteUntil: Number(stored.muteUntil) || 0,
    };
  }

  function spawnOverlay(electron) {
    const env = { ...process.env };
    // Наследуется от хоста DSH: с этой переменной electron.exe работает как Node и не открывает окно.
    delete env.ELECTRON_RUN_AS_NODE;
    env.OWL_LOG = LOG_FILE;
    env.OWL_STATE = STATE_FILE;
    env.OWL_CLICK = path.join(DSH_HOME, 'pet-owl-click.json');
    env.OWL_HISTORY = HISTORY_FILE;
    env.OWL_SETTINGS = SETTINGS_FILE;
    env.OWL_DEBUG = cfg.debug ? '1' : '0';
    // Скриншоты нужны только приёмке: без отладки окно не пишет PNG на каждое письмо.
    if (cfg.debug) env.OWL_SHOT = path.join(DSH_HOME, 'pet-owl-shot.png');
    // Окно показывает автозапуск так, как его решил хост: конфиг сильнее дефолта окна.
    env.OWL_START_WITH_DSH = wantsAutostart(cfg) ? '1' : '0';
    // Конфиг плагина — значения по умолчанию для окна настроек: иначе первое сохранение
    // в окне перезаписало бы типы и тихие часы из профиля пустыми значениями.
    env.OWL_TYPES = JSON.stringify(cfg.types);
    env.OWL_QUIET_FROM = String(cfg.quietHours.from || '');
    env.OWL_QUIET_TO = String(cfg.quietHours.to || '');
    env.OWL_MIN_GAP = String(cfg.minGapMs);
    // Настройка языка, а не разрешённый код: 'auto' окно разрешит по своей локали.
    env.OWL_LANG = String(readStoredSettings().language || cfg.language || 'auto');
    if (cfg.hotkey) env.OWL_HOTKEY = String(cfg.hotkey);
    try {
      child = spawn(electron, [path.join(HERE, 'overlay')], { stdio: 'ignore', env, windowsHide: true });
      log('overlay spawn pid', child.pid);
    } catch (error) {
      spawnFailures += 1;
      log('failed to start overlay:', error?.message || error);
      return null;
    }
    child.on('error', (error) => {
      spawnFailures += 1;
      log('overlay process error:', error?.message || error);
      child = null;
    });
    child.on('exit', (code, signal) => {
      log('overlay exited', code, signal || '');
      child = null;
    });
    return child;
  }

  async function startOverlay() {
    const current = readState();
    if (current && (await health(current))) return current;

    if (!child || child.exitCode !== null) {
      if (spawnFailures >= 3) return null;
      const electron = findElectron(cfg);
      if (!electron) {
        spawnFailures = 3;
        if (!reportedMissingElectron) {
          reportedMissingElectron = true;
          log('Electron not found; run setup-electron.ps1 or set electronPath in the plugin config');
          showElectronHelp();
        }
        return null;
      }
      spawnOverlay(electron);
    }

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const state = readState();
      if (state && (await health(state))) {
        log('overlay ready on port', state.port, 'profile', PROFILE || 'default');
        try { fs.unlinkSync(ELECTRON_MARKER); } catch { /* отметки нет — и хорошо */ }
        return state;
      }
      await sleep(120);
    }
    log('overlay did not report a port in time');
    return null;
  }

  // Автозапуск и первое письмо могут прийти одновременно: общий незавершённый запуск
  // не даёт поднять второй Electron и потерять токен первого.
  let starting = null;
  function ensureOverlay() {
    if (!starting) starting = startOverlay().finally(() => { starting = null; });
    return starting;
  }

  function post(state, payload) {
    return new Promise((resolve) => {
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const req = http.request({
        host: '127.0.0.1',
        port: state.port,
        path: '/notify',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-owl-token': state.token },
        timeout: 3000,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode === 204 || res.statusCode === 200));
      });
      req.on('error', (error) => { log('bridge error:', error?.message || error); resolve(false); });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.end(body);
    });
  }

  function rememberTitle(sessionId, title) {
    if (!sessionId || !title) return;
    titles.set(sessionId, String(title));
    if (titles.size > 300) titles.delete(titles.keys().next().value);
  }

  function projectOf(session) {
    const cwd = session && session.header && session.header.cwd;
    if (!cwd) return '';
    try { return path.basename(String(cwd)) || String(cwd); } catch { return ''; }
  }

  function sessionNameOf(session, sessionId, lang) {
    try {
      const snapshot = ctx.sessionTitle && ctx.sessionTitle.get(session);
      if (snapshot && snapshot.title) return String(snapshot.title);
    } catch { /* the title service is optional in a minimal composition */ }
    const remembered = titles.get(sessionId);
    if (remembered) return remembered;
    const raw = String(sessionId || '').replace(/^session-/, '');
    return raw ? tr(lang, 'session.fallback', { id: raw.slice(0, 8) }) : tr(lang, 'session.untitled');
  }

  function contextOf(session, sessionId, lang) {
    return {
      project: clip(projectOf(session), 40),
      sessionName: clip(sessionNameOf(session, sessionId, lang), 80),
    };
  }

  async function notify(kind, title, body, sessionId, context = {}) {
    const now = Date.now();
    const limits = effectiveLimits();
    if (limits.muteUntil > now) {
      log('muted until', new Date(limits.muteUntil).toISOString(), 'skipped:', kind);
      return;
    }
    // Подтверждение и ошибка — не тот случай, когда можно потерять письмо из-за
    // частоты: два approval подряд обязаны дойти оба.
    const important = kind === 'alarm' || kind === 'approval' || kind === 'job-error';
    if (!important && now - lastShownAt < limits.minGapMs) {
      log('rate limit, skipped:', kind);
      return;
    }
    if (inQuietHours(limits.quiet)) {
      log('quiet hours, skipped:', kind);
      return;
    }
    const state = await ensureOverlay();
    if (!state) return;
    const payload = {
      type: 'notify',
      kind,
      title,
      body,
      sessionId: sessionId || null,
      project: context.project || '',
      sessionName: context.sessionName || '',
    };
    const ok = await post(state, payload);
    if (ok) {
      lastShownAt = now;
      log('notify:', kind, '|', title, '|', body, '|', payload.project + ' / ' + payload.sessionName);
    } else {
      // Окно могло умереть: сбрасываем состояние, следующее событие поднимет его снова.
      try { fs.unlinkSync(STATE_FILE); } catch { /* already gone */ }
      if (child) { try { child.kill(); } catch { /* gone */ } child = null; }
    }
  }

  function onSessionEvent(session, event) {
    if (!event || typeof event.type !== 'string') return;
    if (cfg.debug && !seenTypes.has(event.type)) {
      seenTypes.add(event.type);
      log('event type seen:', event.type, 'seq=', event.seq, 'time=', event.time);
    }

    const data = event.data || {};
    const sessionId = session?.id || session?.sessionId || null;

    // Заголовок живёт отдельным log-only событием. Запоминаем его до фильтра
    // реплея: после перезагрузки плагина имя уже существующей сессии нужно.
    if (event.type === 'session/title') {
      if (data.title) rememberTitle(sessionId, data.title);
      return;
    }

    if (typeof event.time === 'number' && event.time < startedAt) return; // реплей журнала при ресюме
    const key = (sessionId || '') + ':' + event.seq;
    if (event.seq !== undefined) {
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 500) seen.clear();
    }

    // job/settled — это каждый шаг инструмента, а не конец работы. Раньше сова
    // приносила «Готово» на каждую команду; теперь письмо одно на ход.
    if (event.type === 'job/settled') return;

    // Типы событий можно выключить из окна настроек — читаем их перед каждым письмом.
    const types = effectiveLimits().types;

    if (event.type === 'turn/end' && types.job) {
      const header = session?.header || {};
      if (header.origin === 'subagent' || Number(header.delegationDepth) > 0) return;
      const reason = data.reason || {};
      const kind = String(reason.kind || 'completed');
      const lang = currentLanguage();
      if (kind === 'completed') {
        notify('job', tr(lang, 'letter.job.title'), tr(lang, 'letter.job.body'), sessionId, contextOf(session, sessionId, lang));
      } else if (kind === 'error') {
        notify('job-error', tr(lang, 'letter.error.title'), tr(lang, 'letter.error.body'), sessionId, contextOf(session, sessionId, lang));
      } else if (kind === 'blocked') {
        notify('job-error', tr(lang, 'letter.blocked.title'), tr(lang, 'letter.blocked.body'), sessionId, contextOf(session, sessionId, lang));
      }
      return;
    }

    if (event.type === 'approval/asked' && types.approval) {
      const lang = currentLanguage();
      const tool = clip(data.toolName || tr(lang, 'letter.approval.tool'), 30);
      const reason = cfg.showReasons && data.reason ? clip(data.reason, 40) : '';
      const body = reason
        ? tr(lang, 'letter.approval.bodyReason', { tool, reason })
        : tr(lang, 'letter.approval.body', { tool });
      notify('approval', tr(lang, 'letter.approval.title'), body, sessionId, contextOf(session, sessionId, lang));
      return;
    }

    if (event.type === 'user/message' && types.schedule && data.source && data.source.kind === 'schedule') {
      const text = firstText(data.content);
      const lang = currentLanguage();
      if (text) notify('schedule', tr(lang, 'letter.schedule.title'), clip(text, 60), sessionId, contextOf(session, sessionId, lang));
      return;
    }

    if (event.type === 'goal/change' && types.goal) {
      // payload: { operation, ref, goal?: GoalSnapshot { objective, phase, blockedReason? } }
      const snapshot = data.goal || data.change?.goal || null;
      const operation = data.operation || data.change?.operation;
      const objective = clip(snapshot?.objective || '', 60);
      const lang = currentLanguage();
      if (operation === 'complete') notify('job', tr(lang, 'letter.goal.reached'), objective, sessionId, contextOf(session, sessionId, lang));
      else if (operation === 'block') notify('job-error', tr(lang, 'letter.goal.blocked'), clip(snapshot?.blockedReason?.message || objective, 60), sessionId, contextOf(session, sessionId, lang));
    }
  }

  ctx.on('session/event', onSessionEvent);
  ctx.effect(() => () => {
    if (child) { try { child.kill(); } catch { /* gone */ } }
    try { fs.unlinkSync(STATE_FILE); } catch { /* gone */ }
  });

  // Сова — почтальон, а не повод ждать письма: при включённом автозапуске окно поднимается
  // сразу. Запуск идёт фоном, чтобы не задерживать загрузку плагина.
  const autostart = wantsAutostart(cfg);
  if (autostart) {
    log('autostart: starting the owl with DSH');
    void ensureOverlay().then((state) => {
      if (state) log('autostart: overlay ready on port', state.port);
    }).catch((error) => log('autostart failed:', error?.message || error));
  } else {
    log('autostart off: the owl starts with the first letter');
  }

  log('apply:', JSON.stringify({ profile: PROFILE || 'default', types: cfg.types, quietHours: cfg.quietHours, minGapMs: cfg.minGapMs, autostart, electron: findElectron(cfg) }));
}
