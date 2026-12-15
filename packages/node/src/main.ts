// The node process: node packages/node/src/main.ts --home <dir> (Task 20 ruling 10).
// The libuv pool size must be set before anything uses the pool, so the node is imported only after it.
process.env.UV_THREADPOOL_SIZE ??= '16';

const USAGE = 'usage: node packages/node/src/main.ts [--check] --home <dir> | --version';

const homeOf = (argv: string[]): string | null => {
  if (argv.length === 2 && argv[0] === '--home' && argv[1] !== '') return argv[1]!;
  if (argv.length === 1 && argv[0]!.startsWith('--home=') && argv[0]!.length > '--home='.length) return argv[0]!.slice('--home='.length);
  return null;
};

const hostPort = (host: string, port: number): string => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === '--version') {
  const { readFile } = await import('node:fs/promises');
  const { version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
  process.stdout.write(`qubitcent/${version} node ${process.versions.node} openssl ${process.versions.openssl}\n`);
  process.exit(0);
}
// --check goes before or after the home: `--check --home <dir>` or `--home <dir> --check`.
const check = argv[0] === '--check' || argv.at(-1) === '--check';
const home = homeOf(argv[0] === '--check' ? argv.slice(1) : check ? argv.slice(0, -1) : argv);
if (home === null) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}
if (check) {
  // Read-only preflight: no consensus, no network, no key contents.
  const { checkNodeHome, formatChecks } = await import('./doctor.ts');
  try {
    const { text, failed } = formatChecks(home, await checkNodeHome(home));
    process.stdout.write(text);
    process.exit(failed ? 1 : 0);
  } catch (e) {
    process.stderr.write(`qubitcent node check: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

const { QubitcentNode, loadNodeConfig } = await import('./index.ts');

let node: Awaited<ReturnType<typeof QubitcentNode.start>>;
try {
  node = await QubitcentNode.start(await loadNodeConfig(home));
} catch (e) {
  process.stderr.write(`qubitcent node: ${(e as Error).message}\n`);
  process.exit(1);
}

const c = node.config;
process.stdout.write(`qubitcent node ${c.moniker} rpc http://${hostPort(c.rpcHost ?? '127.0.0.1', node.rpcPort())} p2p ${hostPort(c.listenHost, node.p2pPort())}\n`);

let stopping = false;
const shutdown = (): void => {
  if (stopping) return;
  stopping = true;
  node.stop().then(
    () => process.exit(0),
    (e: unknown) => {
      process.stderr.write(`qubitcent node: stop failed: ${(e as Error).message}\n`);
      process.exit(1);
    },
  );
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('message', (m: unknown) => {
  if (typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'shutdown') shutdown();
});
process.on('disconnect', shutdown);
