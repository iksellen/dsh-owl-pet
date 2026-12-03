/**
 * Что именно уедет пользователю в npm-пакете.
 *
 * Запуск:  node tests/package-files.js   (или npm run test:package)
 * Проверяет список файлов из `npm pack --dry-run --json`: runtime и README
 * на месте, внутренние документы (планы, приёмки, AGENTS) — нет.
 */
import { execSync } from 'node:child_process';

const REQUIRED = [
  'package.json',
  'index.js',
  'cordis.patch.yml',
  'overlay/main.js',
  'overlay/preload.js',
  'overlay/index.html',
  'overlay/settings.html',
  'overlay/menu.html',
  'overlay/focus-dsh.ps1',
  'overlay/package.json',
  'locale/ru.json',
  'locale/en.json',
  'locale/zh.json',
  'i18n/ru.json',
  'i18n/en.json',
  'i18n/zh-CN.json',
  'docs/DETAIL.md',
  'icon.svg',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'owl.ps1',
  'demo.ps1',
  'setup-electron.ps1',
  'LICENSE',
];

const FORBIDDEN_PREFIXES = [
  'docs/plans/',
  'docs/evals/',
  'docs/build/',
  'docs/reviews/',
  'tests/',
  'AGENTS',
  'STATUS.md',
];

let failures = 0;
function check(condition, name, detail = '') {
  if (condition) {
    console.log('ok  ', name);
    return;
  }
  failures += 1;
  console.log('FAIL', name, detail);
}

let files = [];
try {
  const raw = execSync('npm pack --dry-run --json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const result = JSON.parse(raw);
  files = (result[0]?.files || []).map((file) => file.path);
  check(files.length > 0, 'npm pack returned a file list');
} catch (error) {
  console.log('FAIL npm pack failed:', error?.message || error);
  process.exit(1);
}

for (const file of REQUIRED) {
  check(files.includes(file), `packed: ${file}`);
}

const leaked = files.filter((file) => FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix)));
check(leaked.length === 0, 'internal documents are not packed', leaked.join(', '));
check(!files.includes('docs/plans/active/current.md'), 'the working plan is not packed');

check(files.some((file) => file.startsWith('assets/screens/') && file.endsWith('.png')), 'packed: at least one screenshot');

if (failures) {
  console.log(`FAILURES: ${failures}`);
  process.exit(1);
}
console.log('PACKAGE LIST OK');
