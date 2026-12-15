import { chooseLanguage, locale, onLanguage } from './language.ts';
import type { Locale } from './language.ts';
import { translator } from './lib/wallet-text.ts';
import type { Translate, WalletCatalog } from './lib/wallet-text.ts';
import english from './wallet-locales/en.ts';
import shared from './site-locales/en.ts';

const catalogs = import.meta.glob<WalletCatalog>(['./wallet-locales/*.ts', '!./wallet-locales/en.ts'], { import: 'default' });

export function watchWalletLanguage(display: (t: Translate) => void) {
  // Listeners return nothing. A failed catalog load is handled inside show.
  return onLanguage(language => { void show(language); });

  async function show(language: Locale): Promise<void> {
    let catalog = english;
    if (language !== 'en') {
      try { catalog = await catalogs['./wallet-locales/' + language + '.ts'](); }
      catch {
        if (language !== locale) return;
        const notice = document.querySelector<HTMLElement>('#translation-error')!;
        notice.textContent = shared.failed;
        notice.hidden = false;
        chooseLanguage('en');
        return;
      }
    }
    if (language !== locale) return;
    const t = translator(catalog, language);
    document.querySelector('meta[name=description]')?.setAttribute('content', t('intro'));
    display(t);
  }
}
