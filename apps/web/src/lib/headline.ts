import type { Locale } from '../language.ts';

// Emphasis follows the translated phrase. Never split by a fixed word count.
const quantum: Record<Locale, string> = {
  en:'quantum era', tr:'Kuantum çağı', de:'Quantenzeitalter', fr:'l’ère quantique',
  pt:'era quântica', es:'era cuántica', id:'era kuantum', ru:'квантовой эры',
  ar:'لعصر الكم', hi:'क्वांटम युग', ja:'量子時代', ko:'양자 시대', 'zh-Hans':'量子时代',
};

export function headlineParts(lang: Locale, title: string) {
  const accent = quantum[lang];
  const index = title.indexOf(accent);
  const stop = lang === 'ja' || lang === 'zh-Hans' ? '。' : lang === 'hi' ? '।' : '.';
  if (index < 0) return [title, '', stop];
  const rest = title.slice(index + accent.length);
  return [title.slice(0, index), accent + (rest ? '' : stop), rest ? rest + stop : ''];
}
