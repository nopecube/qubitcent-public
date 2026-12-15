// Edge handler for the published site. scripts/site-bundle.ts appends `policy` (the response
// headers from dist/_headers) and `assets` (every published file with its SHA-256) to build one
// worker module. Tests: apps/web/test/site-handler.test.ts.
// The edge can normalize Accept-Encoding. Respect the visitor's original preferences,
// including explicit exclusions, and never reuse an ETag across encodings.
function encodingFor(request, compressed, brotli) {
  const raw = request.cf?.clientAcceptEncoding ?? request.headers.get('Accept-Encoding');
  if (!raw) return 'identity';
  const qualities = new Map();
  for (const token of raw.toLowerCase().split(',')) {
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(token);
    if (match) qualities.set(match[1], Number(match[2] ?? 1));
  }
  const wildcard = qualities.get('*');
  const q = name => qualities.get(name) ?? wildcard ?? 0;
  const identity = qualities.get('identity') ?? (wildcard === 0 ? 0 : 1);
  if (compressed) {
    const br = brotli ? q('br') : 0;
    const best = Math.max(br, q('gzip'));
    if (best > 0 && best >= (qualities.get('identity') ?? 0)) {
      return br === best ? 'br' : 'gzip';
    }
  }
  return identity > 0 ? 'identity' : null;
}
function fromBase64(data) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
const alternateHosts = new Set(['www.qubitcent.org', 'qubitcent.com','www.qubitcent.com','qubitcent.net','www.qubitcent.net']);
// Only retire the old reader-facing documents. Crawlers still need robots.txt and security.txt.
const legacyDocuments = new Map([
  ['/protocol.txt', '/protocol/'],
  ['/launch.txt', '/launch/'],
  ['/license.txt', '/license/'],
  ['/NOTICE.txt', '/notices/'],
  ['/DM-Sans-LICENSE.txt', '/notices/#dm-sans'],
  ['/community.txt', '/handover/'],
]);
export default {
  fetch(request) {
    const url = new URL(request.url);
    const headers = new Headers(policy);
    headers.set('Cache-Control','no-store');
    if (!['GET','HEAD'].includes(request.method)) {
      headers.set('Allow','GET, HEAD');
      return new Response(null,{status:405,headers});
    }
    const legacy = legacyDocuments.get(url.pathname);
    if (legacy) {
      const target = new URL(legacy, 'https://qubitcent.org');
      target.search = url.search;
      headers.set('Location', target.href);
      return new Response(null,{status:308,headers});
    }
    if (alternateHosts.has(url.hostname)) {
      headers.set('Location', 'https://qubitcent.org'+url.pathname+url.search);
      return new Response(null,{status:308,headers});
    }
    let path = url.pathname;
    if ((path.endsWith('/index.html') && Object.hasOwn(assets,path)) ||
        (!path.endsWith('/') && Object.hasOwn(assets,path+'/index.html'))) {
      const dest = path.endsWith('/index.html') ? path.slice(0,-10) : path + '/';
      headers.set('Location', 'https://qubitcent.org'+dest+url.search);
      return new Response(null,{status:308,headers});
    }
    if (path.endsWith('/')) path += 'index.html';
    let status = 200;
    let asset = Object.hasOwn(assets,path) && assets[path];
    // Show the page for document navigation only. Missing scripts, RPC calls
    // and data requests must not receive an HTML body in place of their data.
    const accept = request.headers.get('Accept');
    const page = (!accept || accept.includes('text/html') || accept === '*/*') &&
      !/^\/(?:assets|api|rpc|media|releases|\.well-known)(?:\/|$)/.test(path) &&
      !/\.(?!html?$)[^/.]+$/i.test(path);
    if (!asset && page && Object.hasOwn(assets,'/404.html')) {
      path = '/404.html';
      asset = assets[path];
      status = 404;
    }
    if (!asset) {
      headers.set('Content-Type','text/plain; charset=utf-8');
      headers.set('Cache-Control','no-store, no-transform');
      return new Response(request.method==='HEAD'?null:'Not found\n',{status:404,headers});
    }
    const [type, hash, data, br] = asset;
    const compressed = asset.length === 4;
    const coding = encodingFor(request, compressed, !!br);
    headers.set('Vary', 'Accept-Encoding');
    if (coding === null) return new Response(null, { status: 406, headers });
    const tag = '"' + hash + '-' + coding + '"';
    headers.set('Content-Type', type);
    // Archived scripts can be repacked without changing their decoded content.
    // Only the identity representation is guaranteed to be byte-for-byte stable.
    headers.set('ETag', coding === 'identity' ? tag : 'W/' + tag);
    if (coding !== 'identity') headers.set('Content-Encoding', coding);
    // The front proxy can negotiate a different coding on the visitor-facing hop.
    // Keep documents byte-exact. Limit edge transcoding to reviewed static bundles.
    const allowTranscoding = compressed && path.startsWith('/assets/') && /\.(js|css)$/.test(path);
    // Unhashed images change rarely; a day of reuse spares a revalidation on every visit.
    const freshness = path.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : /\.(?:png|jpg|webp|svg|ico)$/.test(path)
        ? 'public, max-age=86400'
        : 'public, max-age=0, must-revalidate';
    headers.set('Cache-Control', status === 404 ? 'no-store, no-transform' : allowTranscoding ? freshness : freshness + ', no-transform');
    if (path.endsWith('/index.html') || path === '/404.html') {
      headers.set('Content-Security-Policy',headers.get('Content-Security-Policy').replace(/connect-src [^;]+/,"connect-src 'none'").replace("worker-src 'self'","worker-src 'none'"));
    }
    const condition = request.headers.get('If-None-Match');
    if (status === 200 && condition?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag)) {
      return new Response(null, { status: 304, headers, encodeBody: 'manual' });
    }
    let body = null;
    if (request.method === 'GET') {
      // Text uses precomputed gzip with optional Brotli. Only identity clients need inflation.
      const bytes = fromBase64(coding === 'br' ? br : data);
      body = compressed && coding === 'identity'
        ? new Response(bytes).body.pipeThrough(new DecompressionStream('gzip'))
        : bytes;
    }
    return new Response(body, { status, headers, encodeBody: 'manual' });
  }
};
