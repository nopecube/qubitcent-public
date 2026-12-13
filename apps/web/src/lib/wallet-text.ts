import { formatAmount, parseAmount } from '@qubitcent/wallet';
import type { Locale } from '../language.ts';
import english from '../wallet-locales/en.ts';

export type WalletCatalog = typeof english;
type Key = keyof WalletCatalog;
type Fields = Record<string, string>;
export type WalletMessage = Key | { key: Key; fields: Fields };
export type Translate = {
  (text: WalletMessage, fields?: Fields): string;
  decimal: string;
  amount(value: bigint): string;
};

export function translator(catalog: WalletCatalog, locale: Locale = 'en'): Translate {
  const decimal = new Intl.NumberFormat(locale).formatToParts(1.1).find(part => part.type === 'decimal')?.value ?? '.';
  function translate(text: WalletMessage, fields: Fields = {}) {
    const key = typeof text === 'string' ? text : text.key;
    const values = typeof text === 'string' ? fields : text.fields;
    return catalog[key].replace(/\{(\w+)\}/g, (_, field: string) => {
      let value = values[field];
      if (value === undefined) throw new Error('Missing wallet placeholder ' + field);
      if (field === 'fee') value = value.replace('.', decimal);
      return locale === 'ar' ? '\u2066' + value + '\u2069' : value;
    });
  }
  return Object.assign(translate, { decimal, amount: (value: bigint) => formatAmount(value).replace('.', decimal) });
}

// A language switch must never reinterpret a draft. Its decimal mark stays fixed until cleared.
// Only an exact base-unit conversion is allowed. Group separators and exponents are rejected.
export const emptyDraft = { raw: '', decimal: '' };
export function updateDraft(previous: typeof emptyDraft, raw: string, t: Translate) {
  return raw === '' ? emptyDraft : { raw, decimal: previous.decimal || t.decimal };
}
export function parseDraft(draft: typeof emptyDraft) {
  if (draft.decimal !== '.' && draft.raw.includes('.')) throw new WalletError('badAmount');
  const digits = draft.raw.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x660))
    .replace(/[०-९]/g, d => String(d.charCodeAt(0) - 0x966));
  return parseAmount(digits.replace(draft.decimal || '.', '.'));
}

// Keep identifiers in session state so a language switch also updates errors and progress.
const englishText = translator(english);
export class WalletError extends Error {
  readonly detail: WalletMessage;
  constructor(detail: WalletMessage) {
    super(englishText(detail));
    this.detail = detail;
  }
}
