// Build-time only. Render the checked-in publications and the installed license notices.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Marked, Renderer, type Tokens } from 'marked';
import { escapeText } from './discovery.ts';

const github = 'https://github.com/nopecube/qubitcent-public/blob/main/';
const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), 'utf8');
const repository = (path: string) => read('../../' + path);

export const publications = {
  protocol: {
    label: 'Protocol', title: 'Protocol specification', category: 'Research proposal',
    summary: 'Explore how Qubitcent encodes a transfer, verifies both signatures and counts votes for the same block.',
    source: 'PROTOCOL.md',
  },
  launch: {
    label: 'Release criteria', title: 'Release criteria', category: 'Network readiness',
    summary: 'Review the evidence required at each stage, from the first research release to a separate decision on real value.',
    source: 'docs/launch.md',
  },
  license: {
    label: 'MIT license', title: 'MIT License', category: 'Open source',
    summary: 'The terms for using, modifying and distributing Qubitcent software and its documentation.',
    source: 'LICENSE',
  },
  notices: {
    label: 'Notices', title: 'Third-party notices', category: 'Attribution',
    summary: 'Copyright and license texts for the software and typeface distributed with the Qubitcent website.',
    source: 'package-lock.json',
  },
} as const;
export type Publication = keyof typeof publications;
export const publicationPaths = Object.keys(publications) as Publication[];
type Chapter = { id: string; title: string };

const encode = (text: string) => escapeText(text).replaceAll('>', '&gt;');
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const labelFor = (title: string) => title.replace(/^\d+\. /, '');

// Keep source links usable from a different directory, without accepting arbitrary
// repository paths or injecting source markup into the published HTML.
class DocumentRenderer extends Renderer {
  chapters: Chapter[] = [];
  ids = new Set<string>();
  section = '';
  sourcePath = '';

  override heading(token: Tokens.Heading) {
    const id = slug(labelFor(token.text));
    if (!id || this.ids.has(id) || ![2, 3].includes(token.depth)) throw new Error('Unexpected heading ' + token.text);
    this.ids.add(id);
    if (token.depth === 2) this.chapters.push({ id, title: labelFor(token.text) });
    this.section = token.text;
    const tag = 'h' + token.depth;
    return '<' + tag + ' id="' + id + '"><a href="#' + id + '">' +
      this.parser.parseInline(token.tokens) + '</a></' + tag + '>\n';
  }

  override link(token: Tokens.Link) {
    const { href } = token;
    if (href.startsWith('https://')) {
      if (new URL(href).protocol !== 'https:') throw new Error('Invalid reference');
      return super.link(token);
    }
    if (!/^(?:docs\/)?[\w-]+\.md(?:#[\w-]+)?$/.test(href)) throw new Error('Unexpected document link ' + href);
    const path = this.sourcePath.startsWith('docs/') ? 'docs/' + href : href;
    return super.link({ ...token, href: github + path });
  }

  override html(): never { throw new Error('Unexpected HTML in publication'); }
  override image(): never { throw new Error('Unexpected image in publication'); }

  override table(token: Tokens.Table) {
    return '<div class="table" role="region" tabindex="0" aria-label="' + encode(this.section) + '">' +
      super.table(token) + '</div>\n';
  }
}

export function renderProposal(markdown: string, path: string) {
  const renderer = new DocumentRenderer();
  renderer.sourcePath = path;
  const parser = new Marked().setOptions({ renderer, async: false, gfm: true });
  const tokens = parser.lexer(markdown);
  const first = tokens.shift();
  if (first?.type !== 'heading' || first.depth !== 1) throw new Error('Missing publication title');
  const body = parser.parser(tokens);
  return { title: first.text as string, body, chapters: renderer.chapters };
}

// A release can add or remove transitive Noble dependencies or install a second
// version below another package. Group only identical texts for the same name.
function nobleNotices() {
  const lock = JSON.parse(repository('package-lock.json'));
  const byName = new Map<string, Set<string>>();
  for (const path of Object.keys(lock.packages)) {
    const pkg = /(?:^|\/)node_modules\/(@noble\/[a-z0-9-]+)$/.exec(path)?.[1];
    if (!pkg) continue;
    const texts = byName.get(pkg) ?? new Set<string>();
    texts.add(repository(path + '/LICENSE'));
    byName.set(pkg, texts);
  }
  return [...byName.keys()].sort().map(title => ({
    id: slug(title), title, text: [...byName.get(title)!].join('\n\n'),
  }));
}

// Keep each original copyright and license. Let the browser reflow hard-wrapped paragraphs.
// The font license stays in the source distribution outside Vite's public directory.
export function licenseTexts(includeDependencies: boolean) {
  const files = [{ id: 'terms', title: 'Qubitcent', text: repository('LICENSE') }];
  if (includeDependencies) {
    for (const pkg of ['react', 'react-dom', 'scheduler']) {
      files.push({ id: slug(pkg), title: pkg, text: repository('node_modules/' + pkg + '/LICENSE') });
    }
    files.push(...nobleNotices());
    const vite = repository('node_modules/vite/LICENSE.md').split('# Licenses of bundled dependencies')[0];
    files.push({ id: 'vite', title: 'vite', text: vite });
    files.push({ id: 'dm-sans', title: 'DM Sans', text: read('licenses/DM-Sans-LICENSE.txt') });
  }
  return files;
}

function paragraphs(source: string) {
  const blocks = source.replaceAll('\r\n', '\n').trim().split(/\n{2,}/);
  return blocks.map(block => {
    // The font license and Vite use plain-text and Markdown headings.
    const lines = block.split('\n').filter(line => !/^-{3,}$/.test(line));
    const first = lines[0] ?? '';
    const heading = /^(?:# |SIL OPEN FONT LICENSE |PREAMBLE$|DEFINITIONS$|PERMISSION & CONDITIONS$|TERMINATION$|DISCLAIMER$)/.test(first);
    const title = heading ? '<h3>' + encode(lines.shift()!.replace(/^# /, '')) + '</h3>' : '';
    return title + (lines.length ? '<p>' + encode(lines.join(' ')) + '</p>' : '');
  }).join('\n');
}

function legal(notices: boolean) {
  const files = licenseTexts(notices);
  const chapters = files.map(({ id, title }) => ({ id, title: notices ? title : 'License terms' }));
  const body = files.map(({ id, title, text }) => {
    if (!notices) {
      // The page title already contains the first line of LICENSE.
      if (!text.startsWith(publications.license.title + '\n')) throw new Error('Review license heading');
      return '<div id="terms" class="legal">' + paragraphs(text.slice(text.indexOf('\n'))) + '</div>';
    }
    return '<h2 id="' + id + '"><a href="#' + id + '">' + encode(title) + '</a></h2>' +
      '<div class="legal">' + paragraphs(text) + '</div>';
  }).join('\n');
  return { chapters, body };
}

// A family of orbital line drawings sharing the axis of the Qubitcent mark.
function orbit(page: Publication) {
  const twist = { protocol: 1, launch: 1.45, license: 0.68, notices: 1.95 }[page];
  const rings = Array.from({ length: 46 }, (_, i) => {
    const angle = i * Math.PI / 45;
    const rx = (95 - 55 * Math.sin(angle * twist)).toFixed(1);
    const x = (79 * Math.cos(angle)).toFixed(1);
    return '<ellipse cx="' + x + '" rx="' + rx + '" ry="135" transform="rotate(' + (i * 2 - 42) + ')"/>';
  });
  return '<svg class="orbit" aria-hidden="true" viewBox="-230 -196 460 392" fill="none">' +
    '<defs><linearGradient id="wire" x2="0.35" y2="1"><stop stop-color="#fff1de"/>' +
    '<stop offset=".37" stop-color="#ffae82"/><stop offset=".76" stop-color="#ff6730"/>' +
    '<stop offset="1" stop-color="#a63c19"/></linearGradient></defs>' +
    '<g transform="rotate(46)" stroke="url(#wire)" stroke-width="1.1">' + rings.join('') + '</g></svg>';
}

export function documentPage(template: string, page: Publication) {
  const info = publications[page];
  const doc = page === 'license' || page === 'notices'
    ? legal(page === 'notices') : renderProposal(repository(info.source), info.source);
  const url = 'https://qubitcent.org/' + page + '/';
  const title = ('title' in doc ? doc.title : info.title + ' · Qubitcent') as string;
  const links = publicationPaths.map(path => '<a href="/' + path + '/"' +
    (path === page ? ' aria-current="page"' : '') + '>' + publications[path].label + '</a>');
  const meta = ['<title>' + encode(title) + '</title>', '<link rel="canonical" href="' + url + '">',
    '<meta name="description" content="' + encode(info.summary) + '">',
    '<meta property="og:url" content="' + url + '">', '<meta property="og:title" content="' + encode(title) + '">',
    '<meta property="og:description" content="' + encode(info.summary) + '">'];
  const index = doc.chapters.map(({ id, title }) => '<a href="#' + id + '">' + encode(title) + '</a>');
  const edition = page === 'protocol' ? ' · ' + title.slice(title.lastIndexOf(' ') + 1) : '';
  const intro = '<p class="category">' + info.category + encode(edition) + '</p><h1 id="title">' +
    info.title + '</h1><p class="deck">' + encode(info.summary) + '</p>';
  const source = '<a class="source" href="' + github + info.source + '">' +
    (page === 'notices' ? 'Dependency versions' : 'View on GitHub') + '</a>';
  const fragments: Record<string, string> = {
    meta: meta.join('\n    '), links: links.join(''), title: intro, art: orbit(page),
    index: index.join(''), body: doc.body, source,
  };
  return template.replace(/<!--document-(\w+)-->/g, (_, part: string) => fragments[part]);
}
