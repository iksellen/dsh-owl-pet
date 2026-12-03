/**
 * Host-side notification contract: what the owl is allowed to show.
 *
 * Run from the project root:  node tests/host-notifications.js
 * No dependencies: a loopback HTTP server stands in for the overlay, so the
 * plugin's real notify path (state file → /health → /notify) is exercised.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-host-test-'));
process.env.DSH_HOME = home;
// Тест живёт в одном «профиле»: имена файлов состояния не должны зависеть от машины.
delete process.env.DSH_PROFILE;
// Диалог «нет Electron» в тесте не нужен и не должен всплывать на машине разработчика.
process.env.OWL_SILENT = '1';
// Автозапуск не должен зависеть от машины: свой Electron тест не ищет и не запускает.
delete process.env.OWL_ELECTRON;
delete process.env.ELECTRON_BINARY;

const received = [];
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (req.url === '/notify') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(204).end();
    });
    return;
  }
  res.writeHead(404).end();
});

const wait = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(condition, name, detail = '') {
  if (condition) {
    console.log('ok  ', name);
    return;
  }
  failures += 1;
  console.log('FAIL', name, detail);
}

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  fs.writeFileSync(path.join(home, 'pet-owl.state.json'), JSON.stringify({
    port,
    token: 'test-token',
    pid: process.pid,
    startedAt: Date.now(),
  }));
  // Язык писем фиксируем: на en-US CI иначе пришёл бы английский.
  const preferences = path.join(home, 'pet-owl-settings.json');
  const writePrefs = (value) => fs.writeFileSync(preferences, JSON.stringify({ language: 'ru', ...value }));
  writePrefs({});

  const { apply } = await import(pathToFileURL(path.join(process.cwd(), 'index.js')).href);
  const handlers = {};
  const ctx = {
    on: (name, fn) => { handlers[name] = fn; },
    effect: () => {},
  };
  apply(ctx, { minGapMs: 0, quietHours: { from: '', to: '' }, startWithDsh: false });

  const session = { id: 'session-abc12345', header: { cwd: 'C:\\work\\owl-pet', delegationDepth: 0 } };
  const child = { id: 'session-sub98765', header: { cwd: 'C:\\work\\owl-pet', delegationDepth: 1, origin: 'subagent' } };
  let seq = 0;
  const emit = (target, type, data) => handlers['session/event'](target, { type, seq: ++seq, time: Date.now(), data });
  const last = () => received[received.length - 1];

  emit(session, 'job/settled', { status: 'completed', label: 'pwsh step' });
  await wait();
  check(received.length === 0, 'job/settled is a step, not a letter');

  emit(session, 'session/title', { title: 'Тестовая сессия', messageSeqs: [1], source: { kind: 'fallback' } });
  emit(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await wait();
  check(received.length === 1, 'turn/end completed notifies once', JSON.stringify(received));
  check(last().kind === 'job' && last().title === 'Готово' && last().body === 'Агент закончил работу', 'completion text');
  check(last().project === 'owl-pet', 'project comes from cwd');
  check(last().sessionName === 'Тестовая сессия', 'session name comes from session/title');
  check(last().sessionId === session.id, 'session id passes through');

  emit(session, 'turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'boom' } } });
  await wait();
  check(received.length === 2 && last().kind === 'job-error', 'turn error notifies as an error');
  check(last().sessionName === 'Тестовая сессия', 'error carries context');

  emit(session, 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } });
  await wait();
  check(received.length === 2, 'user abort is silent');

  emit(session, 'turn/end', { turn: 4, reason: { kind: 'blocked' } });
  await wait();
  check(received.length === 3 && last().title === 'Работа остановилась', 'blocked turn notifies');

  emit(child, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  await wait();
  check(received.length === 3, 'subagent turn/end is silent');

  emit(session, 'approval/asked', { toolName: 'pwsh', reason: 'Сборка' });
  await wait();
  check(received.length === 4 && last().kind === 'approval', 'approval still notifies');
  check(last().project === 'owl-pet' && last().sessionName === 'Тестовая сессия', 'approval carries context');

  emit(session, 'user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Стендап через 10 минут' }] });
  await wait();
  check(received.length === 5 && last().kind === 'schedule' && last().body === 'Стендап через 10 минут', 'schedule notifies');

  emit(session, 'goal/change', { operation: 'complete', goal: { objective: 'Закрыть задачу' } });
  await wait();
  check(received.length === 6 && last().kind === 'job' && last().body === 'Закрыть задачу', 'goal completion notifies');

  ctx.sessionTitle = { get: () => ({ title: 'Заголовок из сервиса' }) };
  emit(session, 'turn/end', { turn: 5, reason: { kind: 'completed' } });
  await wait();
  check(received.length === 7 && last().sessionName === 'Заголовок из сервиса', 'title service wins over the event map');

  // --- настройки из файла: типы, тишина, mute ------------------------------

  fs.writeFileSync(preferences, JSON.stringify({ language: 'ru', types: { schedule: false } }));
  emit(session, 'user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'скрыто' }] });
  await wait();
  check(received.length === 7, 'settings can turn an event type off');

  writePrefs({ types: { schedule: true }, quietHours: { from: '00:00', to: '23:59' } });
  emit(session, 'turn/end', { turn: 6, reason: { kind: 'completed' } });
  await wait();
  check(received.length === 7, 'quiet hours from settings silence letters');

  writePrefs({ muteUntil: Date.now() + 60000 });
  emit(session, 'approval/asked', { toolName: 'pwsh' });
  await wait();
  check(received.length === 7, 'mute holds letters back');

  writePrefs({});
  emit(session, 'approval/asked', { toolName: 'pwsh' });
  await wait();
  check(received.length === 8, 'letters flow again after the mute is over');

  // --- язык писем ----------------------------------------------------------
  writePrefs({ language: 'en' });
  emit(session, 'turn/end', { turn: 7, reason: { kind: 'completed' } });
  await wait();
  check(last().title === 'Done' && last().body === 'The agent finished its turn', 'English letter', JSON.stringify(last()));

  writePrefs({ language: 'zh-CN' });
  emit(session, 'turn/end', { turn: 8, reason: { kind: 'completed' } });
  await wait();
  check(last().title === '完成' && last().body === '智能体已完成本轮工作', 'Chinese letter', JSON.stringify(last()));

  writePrefs({ language: 'ru' });

  // --- лимит частоты не теряет подтверждения ------------------------------
  const beforeGap = received.length;
  apply({ on: (name, fn) => { handlers[name] = fn; }, effect: () => {} },
    { minGapMs: 60000, quietHours: { from: '', to: '' }, startWithDsh: false });
  emit(session, 'turn/end', { turn: 7, reason: { kind: 'completed' } });
  await wait();
  check(received.length === beforeGap + 1, 'the first letter passes the rate limit');
  emit(session, 'approval/asked', { toolName: 'pwsh' });
  await wait();
  check(received.length === beforeGap + 2, 'approval is not dropped by the rate limit');
  emit(session, 'approval/asked', { toolName: 'pwsh' });
  await wait();
  check(received.length === beforeGap + 3, 'two approvals in a row both arrive');

  // --- автозапуск вместе с DSH ----------------------------------------------
  const settingsFile = path.join(home, 'pet-owl-settings.json');
  const stateFile = path.join(home, 'pet-owl.state.json');
  const logFile = path.join(home, 'pet-owl.log');
  const logText = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
  const since = (mark) => logText().slice(mark);
  const freshCtx = () => ({ on: () => {}, effect: () => {} });

  // Живое окно из state-файла переиспользуется, второй Electron не поднимается.
  let mark = logText().length;
  apply(freshCtx(), { startWithDsh: true });
  await wait();
  check(since(mark).includes('autostart: starting the owl with DSH'), 'autostart starts the owl with DSH');
  check(!since(mark).includes('Electron not found'), 'autostart reuses a live overlay');

  // Выключатель в окне настроек сильнее конфига.
  fs.writeFileSync(settingsFile, JSON.stringify({ startWithDsh: false }));
  fs.unlinkSync(stateFile);
  mark = logText().length;
  apply(freshCtx(), { startWithDsh: true });
  await wait();
  check(since(mark).includes('autostart off'), 'the settings window can turn autostart off');
  check(!since(mark).includes('Electron not found'), 'autostart off does not spawn Electron');

  // Без файла настроек значение берётся из конфига; по умолчанию — включено.
  fs.unlinkSync(settingsFile);
  mark = logText().length;
  apply(freshCtx(), {});
  await wait();
  check(since(mark).includes('Electron not found'), 'autostart is on by default');
  mark = logText().length;
  apply(freshCtx(), { startWithDsh: false });
  await wait();
  check(since(mark).includes('autostart off'), 'config can turn autostart off');
} finally {
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
}

if (failures) {
  console.log(`FAILURES: ${failures}`);
  process.exit(1);
}
console.log('ALL CHECKS PASSED');
