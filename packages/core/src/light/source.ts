/** Keep the request URL, but give equivalent host spellings the same witness identity. */
export function trustSource(input: string): { origin: string; base: string } {
  const url = new URL(input);
  const hostname = url.hostname.replace(/\.+$/, '');
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
  const fromMapped = (m: RegExpExecArray): string => {
    const high = Number.parseInt(m[1]!, 16);
    const low = Number.parseInt(m[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  };
  const host = mapped === null ? hostname : fromMapped(mapped);
  const loopback = host === 'localhost' || host === '[::1]' || /^127\.(?:[0-9]+\.){2}[0-9]+$/.test(host);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('trust source requires HTTPS or loopback HTTP, without credentials, query or fragment');
  }
  const port = url.port === '' ? '' : `:${url.port}`;
  if (hostname !== url.hostname) url.hostname = hostname;
  return {
    origin: `${url.protocol}//${loopback ? '127.0.0.1' : host}${port}`,
    base: url.origin + url.pathname.replace(/\/+$/, ''),
  };
}
