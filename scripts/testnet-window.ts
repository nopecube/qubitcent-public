import { reviewTestnetWindow } from '../packages/node/src/testnet-window.ts';

const [directory, option, ...extra] = process.argv.slice(2);
if (!directory || directory.startsWith('-') || (option !== undefined && option !== '--plan') || extra.length) {
  console.error('Usage: node scripts/testnet-window.ts <evidence-dir> [--plan]');
  process.exitCode = directory === '--help' ? 0 : 2;
} else {
  try {
    const report = await reviewTestnetWindow(directory, option === '--plan');
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'pending') process.exitCode = 3;
  } catch (error) {
    console.error('Window review stopped:', (error as Error).message);
    process.exitCode = 1;
  }
}
