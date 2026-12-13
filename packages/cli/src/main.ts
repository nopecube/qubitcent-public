// The Qubitcent research command line.
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helpText, isLocale, messages, pathMessage, usageText } from './messages.ts';
import type { Locale } from './messages.ts';

const DEFAULT_VECTOR_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../test-vectors/qce1');

function flags(args: string[], allowed: readonly string[]): Map<string, string> | null {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]!;
    const value = args[i + 1];
    if (!allowed.includes(name) || values.has(name) || value === undefined || value === '' || value.startsWith('--')) return null;
    values.set(name, value);
  }
  return values;
}

async function main(args: string[]): Promise<number> {
  let locale: Locale = 'en';
  const usage = (): number => {
    console.error(usageText(locale));
    return 2;
  };
  if (args[0] === '--lang') {
    if (!isLocale(args[1])) return usage();
    locale = args[1];
    args = args.slice(2);
  }
  if (args.length === 1 && args[0] === '--help') {
    console.log(helpText(locale));
    return 0;
  }
  const copy = messages[locale];
  const [command, sub, ...rest] = args;
  if (command === 'devnet' && (sub === 'init' || sub === 'start')) {
    const opts = flags(rest, sub === 'init' ? ['--dir', '--validators', '--base-port', '--batch-transfers'] : ['--dir']);
    if (opts === null || (opts.get('--validators') ?? '4') !== '4') return usage();
    const dir = opts.get('--dir') ?? 'devnet';
    const { initDevnet, runDevnet } = await import('./devnet.ts');
    if (sub === 'init') {
      const port = opts.get('--base-port') ?? '26656';
      if (!/^[0-9]+$/.test(port)) return usage();
      const batch = opts.get('--batch-transfers');
      if (batch !== undefined && batch !== '1') return usage();
      await initDevnet(dir, Number(port), batch === '1');
      console.log(pathMessage(copy.initialized, dir));
    } else {
      await runDevnet(dir);
    }
    return 0;
  }
  if (command === 'bench') {
    const opts = flags(args.slice(1), ['--iterations', '--out']);
    if (opts === null) return usage();
    const count = opts.get('--iterations') ?? '3';
    if (!/^[1-9][0-9]*$/.test(count)) return usage();
    const { runBench } = await import('@qubitcent/bench');
    const record = `${JSON.stringify(await runBench(Number(count)), null, 2)}\n`;
    const out = opts.get('--out');
    if (out === undefined) process.stdout.write(record);
    else {
      await writeFile(out, record, { flag: 'wx' });
      console.log(pathMessage(copy.benchmark, out));
    }
    return 0;
  }
  if (command !== 'vectors' || (sub !== 'gen' && sub !== 'check')) return usage();
  const opts = flags(rest, ['--dir']);
  if (opts === null) return usage();
  const dir = opts.get('--dir') ?? DEFAULT_VECTOR_DIR;
  const { checkVectors, writeVectorFiles } = await import('./vectors.ts');
  if (sub === 'gen') {
    await writeVectorFiles(dir);
    console.log(pathMessage(copy.written, dir));
    return 0;
  }
  const r = await checkVectors(dir);
  if (r.ok) {
    console.log(pathMessage(copy.checked, dir));
    return 0;
  }
  for (const f of r.failures) console.error(f);
  console.error(`vectors check failed: ${r.failures.length} problem(s)`);
  return 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`qubitcent: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
