import { exportObserverDay } from '../packages/node/src/testnet-export.ts';

const [home, dir, day, operator, ...extra] = process.argv.slice(2);
if (!home || !dir || !day || !operator || extra.length) {
  console.error('Usage: node scripts/testnet-export.ts <observer-home> <evidence-dir> <YYYY-MM-DD> <operator>');
  process.exitCode = 2;
} else {
  try { console.log(JSON.stringify(await exportObserverDay(home, dir, day, operator), null, 2)); }
  catch (error) {
    console.error('Observer export failed: ' + (error as Error).message);
    process.exitCode = 1;
  }
}
