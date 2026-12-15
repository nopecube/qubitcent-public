import { trustSource } from '@qubitcent/core';

export interface NodeStatus { rpcMode?: unknown; chainIdHex: string; height: string; step: string; finality?: unknown; [key: string]: unknown; }
const MAX_RPC_JSON_BYTES = 4 * 1024 * 1024;
const RPC_TIMEOUT_MS = 10_000;

async function readJson(response: Response, maxBytes = MAX_RPC_JSON_BYTES): Promise<Record<string, unknown>> {
  if (!response.ok || response.body === null) { void response.body?.cancel().catch(() => {}); throw new Error(`RPC ${response.status}`); }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) { void response.body.cancel().catch(() => {}); throw new Error('RPC response too large'); }
  const reader = response.body.getReader(); const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0; let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > maxBytes) throw new Error('RPC response too large');
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  finally { reader.releaseLock(); }
  const value: unknown = JSON.parse(text + decoder.decode());
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('RPC returned invalid JSON');
  return value as Record<string, unknown>;
}

export class NodeClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  constructor(baseUrl: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.baseUrl = trustSource(baseUrl).base; this.fetchImpl = fetchImpl;
  }
  private url(path: string): URL {
    const url = new URL(this.baseUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
    return url;
  }
  private async request(input: URL, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl.call(globalThis, input, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
  }
  private async get<T>(path: string, prove = false): Promise<T> {
    const url = this.url(path);
    if (prove) url.searchParams.set('prove', '1');
    return await readJson(await this.request(url)) as T;
  }
  status(): Promise<NodeStatus> { return this.get('/status'); }
  account(address: string, prove = false): Promise<Record<string, unknown>> { return this.get(`/account/${encodeURIComponent(address)}`, prove); }
  tx(id: string): Promise<Record<string, unknown>> { return this.get(`/tx/${encodeURIComponent(id)}`); }
  genesis(): Promise<Record<string, unknown>> { return this.get('/genesis'); }
  async submit(tx: Uint8Array): Promise<Record<string, unknown>> {
    const response = await this.request(this.url('/tx'), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: tx as BodyInit });
    const result = await readJson(response, 64 * 1024);
    if (!response.ok || (result.code !== 'OK' && result.code !== 'M_DUPLICATE')) {
      // Show only text fields from the server; an object would print as "[object Object]".
      const reason = typeof result.message === 'string' ? result.message : typeof result.code === 'string' ? result.code : `RPC ${response.status}`;
      throw new Error(reason);
    }
    return result;
  }
  async waitForTx(id: string, timeoutMs = 30_000, intervalMs = 700): Promise<Record<string, unknown>> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) { try { const found = await this.tx(id); if (found) return found; } catch { /* not indexed yet */ } await new Promise((resolve) => setTimeout(resolve, intervalMs)); }
    throw new Error('TX_WAIT_TIMEOUT');
  }
}
