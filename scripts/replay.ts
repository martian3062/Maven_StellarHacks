// npm run replay -- run.json. Read-only: no payment is made.
import { readFileSync } from 'node:fs';
import { pretty, replayPolicies } from '@maven/protocol';

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run replay -- <run.json>');
  process.exit(2);
}
const m = JSON.parse(readFileSync(file, 'utf8'));
console.log(`Replay of ${m.scenario} (${m.attempts.length} recorded attempts). Alternative bills are simulations.\n`);
for (const p of replayPolicies(m)) {
  console.log(`${p.label.padEnd(32)} ${String(p.completedRows).padStart(2)} rows  ${pretty(p.amount).padStart(6)}  ${p.simulated ? (p.modeled ? '[simulated, modeled]' : '[simulated]') : '[actual]'}  ${p.note}`);
}
