// Wires one gateway and one agent SDK together over HTTP on localhost, with a
// MOCK channel and MOCK generation routes. Separate identities, separate databases.
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { generateIdentity, loadFixture, MockChain, type Asset } from '@maven/protocol';
import { createGateway, mockRoutes } from '@maven/gateway';
import { MavenClient, type SdkEvent, type Task } from '@maven/agent-sdk';

export const ROOT = resolve(import.meta.dirname, '..');
export const FIXTURE_DIR = join(ROOT, 'fixtures', 'release-v1');
export const ASSET: Asset = { id: 'mock:mUSD', code: 'mUSD', decimals: 7 };
export const NETWORK = 'mock-testnet';

export interface RunOptions {
  scenario: string;
  task?: Task;
  budget?: bigint;
  truncateSeqs?: number[];
  onEvent?: (e: SdkEvent) => void;
  gatewayLog?: (m: string) => void;
  workDir?: string;
}

export async function runScenario(opts: RunOptions) {
  const work = opts.workDir ?? join(ROOT, '.maven', `${opts.scenario}-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  const provider = generateIdentity();
  const payer = generateIdentity();
  const recipient = `mock-recipient:${provider.publicKey.slice(0, 16)}`;
  const chain = new MockChain(NETWORK);
  const fixture = loadFixture(FIXTURE_DIR);
  const gw = createGateway({
    provider, recipient, network: NETWORK, asset: ASSET, chain,
    routes: mockRoutes(FIXTURE_DIR, opts.scenario === 'guard' ? 'happy' : opts.scenario),
    dbPath: join(work, 'gateway.db'),
    truncateSeqs: new Set(opts.truncateSeqs ?? []),
    log: opts.gatewayLog,
  });
  await new Promise<void>((r) => gw.server.listen(0, '127.0.0.1', r));
  const port = (gw.server.address() as AddressInfo).port;
  const client = new MavenClient({
    baseUrl: `http://127.0.0.1:${port}`,
    payer, providerKey: provider.publicKey, network: NETWORK, asset: ASSET, recipient,
    budget: opts.budget ?? 6400n, chain, dbPath: join(work, 'payer.db'), scenario: opts.scenario, onEvent: opts.onEvent,
  });
  try {
    const task: Task = opts.task ?? { action: 'extract_status', itemIds: fixture.itemIds };
    return await client.run(task, fixture);
  } finally {
    gw.server.closeAllConnections();
    await new Promise((r) => gw.server.close(r));
    gw.store.db.close();
    client.close();
    if (!opts.workDir) rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
