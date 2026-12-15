import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir } from 'node:fs/promises';
import { languages, isLocale } from '../src/language.ts';
import { emptyDraft, parseDraft, translator, updateDraft, WalletError } from '../src/lib/wallet-text.ts';
import type { WalletCatalog } from '../src/lib/wallet-text.ts';
import english from '../src/wallet-locales/en.ts';
import turkish from '../src/wallet-locales/tr.ts';

test('all wallet catalogs preserve the English keys, interpolation slots and test asset symbol', async () => {
  const files = await readdir(new URL('../src/wallet-locales/', import.meta.url));
  const locales = Object.keys(languages);
  assert.deepEqual(files.filter(f => f.endsWith('.ts')).sort(), locales.map(l => l + '.ts').sort());
  const slots = (value: string) => value.match(/\{\w+\}/g)?.sort() ?? [];
  const sample = { part: 'A', amount: '100001', height: '42', fee: '3.14159', prefix: 'tqc', max: '9.95' };
  for (const locale of locales) {
    assert.ok(isLocale(locale));
    const catalog: WalletCatalog = (await import('../src/wallet-locales/' + locale + '.ts')).default;
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(english).sort(), locale);
    const t = translator(catalog, locale);
    for (const key of Object.keys(english) as Array<keyof WalletCatalog>) {
      const label: string = locale + '.' + key;
      assert.ok(catalog[key].trim().length > 0, label);
      assert.deepEqual(slots(catalog[key]), slots(english[key]), label);
      if (english[key].includes('tQC')) assert.ok(catalog[key].includes('tQC'), label);
      assert.doesNotMatch(t(key, sample), /[{}]/, label);
    }
    if (locale === 'ar') assert.ok(t('chooseFile', sample).includes('\u2066A\u2069'));
    if (locale !== 'en') assert.notEqual(t('intro'), english.intro);
    const raw = '12000000000000000000000' + t.decimal + '00000001';
    const draft = updateDraft(emptyDraft, raw, t);
    assert.equal(t.amount(parseDraft(draft)), raw, locale);
    assert.throws(() => parseDraft(updateDraft(emptyDraft, '3' + t.decimal + '5' + t.decimal + '7', t)), locale);
  }
});

test('language changes keep the exact draft amount, including values beyond floating point precision', () => {
  const en = translator(english);
  const tr = translator(turkish, 'tr');
  const draft = updateDraft(emptyDraft, '1,00000001', tr);
  assert.equal(parseDraft(draft), 100000001n);
  assert.equal(en.amount(parseDraft(draft)), '1.00000001');
  assert.equal(parseDraft(updateDraft(draft, '1,00000002', en)), 100000002n);
  const cleared = updateDraft(draft, '', en);
  assert.equal(parseDraft(updateDraft(cleared, '1.00000003', en)), 100000003n);
  assert.throws(() => parseDraft(updateDraft(emptyDraft, '1.234', tr)));
  assert.throws(() => parseDraft(updateDraft(emptyDraft, '1,234', en)));
  assert.throws(() => parseDraft(updateDraft(emptyDraft, '1.234,5', tr)));
  assert.throws(() => parseDraft(updateDraft(emptyDraft, '1e3', en)));
  const error = new WalletError({ key: 'lowFee', fields: { fee: '1.027' } });
  assert.match(en(error.detail), /1\.027 tQC/);
  assert.match(tr(error.detail), /1,027 tQC/);
});
