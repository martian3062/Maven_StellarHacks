// npm run verify -- run.json  [--fixture dir]. Exit code 1 if any layer fails.
import { readFileSync } from 'node:fs';
import { loadFixture, verifyManifest } from '@maven/protocol';
import { FIXTURE_DIR } from './harness.ts';

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run verify -- <run.json> [--no-fixture]');
  process.exit(2);
}
const m = JSON.parse(readFileSync(file, 'utf8'));
const fixture = process.argv.includes('--no-fixture') ? null : loadFixture(FIXTURE_DIR);
const report = verifyManifest(m, fixture);
for (const c of report.checks) console.log(`${c.status.toUpperCase().padEnd(10)} ${c.layer.padEnd(14)} ${c.details.join('; ')}`);
console.log(report.ok ? '\nVERIFIED (no layer failed; see unverified layers above)' : '\nMISMATCH');
process.exit(report.ok ? 0 : 1);
