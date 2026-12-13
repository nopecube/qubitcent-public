import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { languages } from '../../../apps/web/src/language.ts';
import { helpText, isLocale, messages, pathMessage, usageText } from '../src/messages.ts';

const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('CLI catalogs match site languages and preserve the commands and output paths', () => {
  assert.deepEqual(Object.keys(messages).sort(), Object.keys(languages).sort());
  for (const locale of Object.keys(languages)) {
    assert.ok(isLocale(locale));
    const copy = messages[locale];
    assert.deepEqual(Object.keys(copy), Object.keys(messages.en));
    if (locale !== 'en') assert.notEqual(copy.guide, messages.en.guide);
    for (const key of ['initialized', 'benchmark', 'written', 'checked'] as const) {
      assert.equal(copy[key].split('{path}').length, 2);
      const path = 'dir with spaces/$&/test';
      assert.ok(pathMessage(copy[key], path).includes(path));
    }
    const help = helpText(locale);
    for (const command of ['vectors check', 'devnet init', 'devnet start']) {
      assert.ok(help.includes(`--lang ${locale} ${command}`));
    }
  }
});

test('CLI help uses stdout with an English default and an optional leading language', () => {
  for (const locale of ['en', 'tr', 'ar', 'zh-Hans'] as const) {
    const result = run(...(locale === 'en' ? [] : ['--lang', locale]), '--help');
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, helpText(locale) + '\n');
  }
});

test('CLI rejects missing, unknown, repeated or misplaced languages and unexpected flags', () => {
  for (const args of [
    ['--lang'], ['--lang', '__proto__', '--help'], ['--lang', 'unknown', '--help'], ['--help', 'bench'],
    ['vectors', 'check', '--lang', 'de'], ['--lang', 'tr', '--lang', 'en', '--help'],
    ['--lang', 'tr', 'devnet', 'init', '--validators', '3'], ['--lang', 'tr', 'bench', '--unknown'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, usageText(args[1] === 'tr' ? 'tr' : 'en') + '\n');
  }
});

test('CLI translates the vector success summary without changing technical errors or exit codes', () => {
  const checked = run('vectors', 'check');
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^vectors ok: /);
  const path = checked.stdout.slice('vectors ok: '.length).trimEnd();
  const localized = run('--lang', 'tr', 'vectors', 'check');
  assert.equal(localized.status, 0, localized.stderr);
  assert.equal(localized.stdout, pathMessage(messages.tr.checked, path) + '\n');
  const missing = ['vectors', 'check', '--dir', 'missing-cli-test-vectors'];
  const englishError = run(...missing);
  const localizedError = run('--lang', 'fr', ...missing);
  assert.equal(englishError.status, 1);
  assert.equal(localizedError.status, 1);
  assert.equal(localizedError.stderr, englishError.stderr);
  assert.equal(localizedError.stdout, '');
});
