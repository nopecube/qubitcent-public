import { readFileSync } from 'node:fs';
import type { Locale } from './src/language.ts';
import { languages } from './src/language.ts';
import { escapeText as esc, homePath, locales, metaLinks, catalogUrl } from './discovery.ts';
import type english from './src/site-locales/en.ts';

// The reviewed English document is the source of the visible plan.
export function englishPlan() {
  const source = readFileSync(new URL('../../docs/community-handover.md', import.meta.url), 'utf8');
  const blocks = source.trim().split(/\r?\n\r?\n/).map(s => s.replace(/\s+/g, ' '));
  if (blocks.length !== 14 || !blocks[13].startsWith('The website serves')) throw new Error('Review handover sections');
  const heading = (i: number) => blocks[i].replace(/^## /, '');
  return {
    title: 'Community handover', summary: blocks[1], asOf: heading(2), status: blocks[3],
    process: heading(4), note: blocks[5],
    steps: blocks.slice(6, 10).map((block, i) => {
      const match = /^(\d)\. \*\*(.+)\.\*\* (.+)$/.exec(block);
      if (!match || Number(match[1]) !== i + 1) throw new Error('Invalid handover step');
      return [match[2], match[3]];
    }),
    rights: heading(10), users: blocks[11], launch: blocks[12],
    pending: 'Proposed', home: 'Overview', readPlan: 'Explore the four steps',
  };
}

// An exploded, twisted bundle of copper strands. The terminal count is
// decorative, unrelated to voting power, governance seats or network size.
function wires() {
  const { PI, sin, cos, round } = Math;
  const xy = (x: number, y: number) => round(x * 10) / 10 + ' ' + round(y * 10) / 10;
  const outer = (a: number) => xy(437 + 145 * cos(a) - 84 * sin(a), 227 + 69 * cos(a) + 177 * sin(a));
  const count = 12;
  const ribbons = [];
  const terminals = [];
  for (let i = 0; i < count; i++) {
    const a = 2 * PI * i / count - 0.18;
    const point = outer(a);
    const curves = [];
    let middle = '';
    for (let j = -11; j <= 11; j++) {
      // Two cubic arcs share a tangent at the narrowest cross-section.
      const s = a + j * 0.026;
      const t = s - 0.75;
      const neck = xy(252 + 18 * cos(t), 232 + 60 * sin(t));
      const d = 'M' + xy(112 + 48 * cos(t + 1.14), 280 + 52 * sin(t + 1.14)) +
        'C' + xy(175 + 38 * cos(t + 1.14), 272 + 112 * sin(t + 1.14)) + ' ' +
        xy(193 + 18 * cos(t), 247 + 71 * sin(t + 0.37)) + ' ' + neck +
        'S' + xy(411 + 181 * cos(s - 0.94), 227 + 229 * sin(s - 0.94)) + ' ' + outer(a + j * 0.001);
      curves.push(d);
      if (j === 0) middle = d;
    }
    const color = i % 3 === 1 ? 'carbon' : 'copper';
    ribbons.push('<path stroke="url(#' + color + ')" d="' + curves.join('') + '"/>');
    terminals.push('<path class="trace" stroke="url(#light)" pathLength="100" d="' + middle + '"/>' +
      '<use href="#terminal" transform="translate(' + point + ')"/>');
  }
  return '<g stroke-width="0.98">' + ribbons.join('') + '</g>' + terminals.join('');
}

export async function handover(template: string, lang: Locale) {
  const labels: typeof english = (await import(catalogUrl('site-locales', lang))).default;
  const plan: ReturnType<typeof englishPlan> = lang === 'en' ? englishPlan() : (await import(catalogUrl('handover', lang))).default;
  const values: Record<string, string> = {
    ...labels, ...plan, steps: '', home: homePath(lang), homeLabel: plan.home, code: lang.slice(0, 2).toUpperCase(),
  };
  const links = locales.map(key => '<a lang="' + key + '" hreflang="' + key + '" href="' + homePath(key) + 'handover/"' +
    (lang === key ? ' aria-current="page"' : '') + '>' + languages[key] + '</a>');
  const contents = plan.steps.map(([name], i) => '<a href="#step-' + (i + 1) + '"><b>0' + (i + 1) + '</b>' + esc(name) + '</a>');
  const steps = plan.steps.map(([name, body], i) =>
    '<article id="step-' + (i + 1) + '"><small>0' + (i + 1) + '</small><div><h3>' + esc(name) +
    '</h3><p>' + esc(body) + '</p></div></article>');
  return template.replace('lang="en"', 'lang="' + lang + '" dir="' + (lang === 'ar' ? 'rtl' : 'ltr') + '"')
    .replace('<!--discovery-->', metaLinks(lang, 'handover/', plan.title + ' · Qubitcent', plan.summary, plan.summary))
    .replace('<!--languages-->', links.join('\n'))
    .replace('<!--wires-->', wires())
    .replace('<!--steps-->', steps.join('\n'))
    .replace('<!--contents-->', contents.join('\n'))
    .replace(/\{\{(\w+)\}\}/g, (_, key: string) => esc(values[key]));
}
