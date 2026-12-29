import { documentPage, publicationPaths } from './documents.ts';
import { testnet } from './testnet.ts';
import { handover } from './handover.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, normalizePath } from 'vite';
import english from './src/site-locales/en.ts';
import react from '@vitejs/plugin-react';
import { fillText, homePath, locales, overview, sitemap } from './discovery.ts';

const root = import.meta.dirname;
const walletIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 8V5a1 1 0 0 0-1-1H6a3 3 0 0 0-3 3v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H5a2 2 0 1 1 0-4M21 12h-5a2 2 0 0 0 0 4h5M16 14h.2"/></svg>';
const common = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none';";
const wallet = " worker-src 'self'; connect-src 'self' https: http://127.0.0.1:* http://localhost:*;";
const headers = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const responsePolicy = common + wallet + " frame-ancestors 'none'";
const reader = 'protocol/index.html';
const entryModules = new Set(['core', 'wallet'].map(pkg =>
  normalizePath(resolve(root, '../../packages', pkg, 'src/index.ts'))));

export default defineConfig(({ command }) => ({
  plugins: [react(), {
    name: 'qubitcent-pages',
    // These two entry modules only export symbols and a version constant. Tell
    // Rolldown so it can keep signing and verification in the lazy wallet chunk.
    transform(code, id) {
      if ('rolldownVersion' in this.meta && entryModules.has(id)) {
        return { code, map: null, moduleSideEffects: false };
      }
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        const isWallet = context.filename.endsWith('wallet.html');
        const link = isWallet ? '<a class="action compact secondary" href="/"><span data-t="overview"></span></a>'
          : '<a class="action compact" href="/wallet.html">' + walletIcon + '<span data-t="wallet"></span></a>';
        const header = readFileSync(resolve(root, 'src/header.html'), 'utf8').replace('<!--primary-link-->', link);
        // Vite development uses inline HMR. Published documents have no inline scripts.
        const policy = common + (isWallet ? wallet : " connect-src 'none';");
        if (command === 'build') html = html.replace('<meta charset="UTF-8">', '<meta charset="UTF-8">\n    <meta http-equiv="Content-Security-Policy" content="' + policy + '">');
        const publication = publicationPaths.find(key => context.path === '/' + key + '/' || context.path === '/' + key + '/index.html');
        if (publication) return command === 'serve' ? documentPage(html, publication) : html;
        if (context.path === '/testnet/index.html' || context.path === '/testnet/') {
          return command === 'serve' ? testnet(html, 'en') : html;
        }
        if (context.path === '/handover/index.html' || context.path === '/handover/') {
          return command === 'serve' ? handover(html, 'en') : html;
        }
        html = html.replace('<!--header-->', header);
        if (isWallet) return fillText(html, english);
        if (command === 'serve') return overview(html, 'en');
        return html;
      },
    },
    generateBundle() {
      // HSTS belongs to the published HTTPS host only, never to the loopback dev and preview servers.
      const published = { ...headers, 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' };
      const lines = Object.entries(published).map(([name, value]) => '  ' + name + ': ' + value);
      this.emitFile({ type: 'asset', fileName: '_headers',
        source: ['/*', ...lines, '  Content-Security-Policy: ' + responsePolicy, ''].join('\n') });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0];
        const key = publicationPaths.find(name => path === '/' + name || path === '/' + name + '/' || path === '/' + name + '/index.html');
        if (!key) return next();
        try {
          const template = readFileSync(resolve(root, reader), 'utf8');
          void server.transformIndexHtml('/' + key + '/', template).then(html => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
          }).catch(next);
        } catch (error) { next(error); }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', responsePolicy);
        next();
      });
    },
  }, {
    name: 'localized-overviews',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      async handler(_, bundle) {
        for (const [path, render] of [['index.html', overview], ['handover/index.html', handover], ['testnet/index.html', testnet]] as const) {
          const index = bundle[path];
          if (index?.type !== 'asset' || typeof index.source !== 'string') this.error('Missing template ' + path);
          const template = index.source;
          for (const lang of locales) {
            const source = await render(template, lang);
            if (lang === 'en') index.source = source;
            else this.emitFile({ type: 'asset', fileName: homePath(lang).slice(1) + path, source });
          }
        }
        const base = bundle[reader];
        if (base?.type !== 'asset' || typeof base.source !== 'string') this.error('Missing document template');
        const template = base.source;
        for (const key of publicationPaths) {
          const source = documentPage(template, key);
          if (key === 'protocol') base.source = source;
          else this.emitFile({ type: 'asset', fileName: key + '/index.html', source });
        }
        this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: sitemap });
      },
    },
  }],
  server: { host: '127.0.0.1', headers },
  preview: { host: '127.0.0.1', headers },
  build: {
    target: 'es2022',
    rolldownOptions: { input: { protocol: resolve(root, reader), testnet: resolve(root, 'testnet/index.html'), handover: resolve(root, 'handover/index.html'), index: resolve(root, 'index.html'), wallet: resolve(root, 'wallet.html') } },
  },
}));
