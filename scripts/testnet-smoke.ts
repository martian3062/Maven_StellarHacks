// PRD §10, 20 Dec: fund mUSD, open a channel, test two exact increments, close and
// check balances. Saves hashes to runs/testnet-smoke.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sign as edSign } from 'node:crypto';
import { generateIdentity, verifyMessage } from '@maven/protocol';
import { channelState, closeChannel, commitmentBytes, keypairFromCli, loadTestnetConfig, openChannel, prepareCommitment, Soroban, tokenBalance } from '@maven/stellar';
import { ROOT } from './harness.ts';

const cfg = loadTestnetConfig(join(ROOT, '.maven', 'testnet.json'));
const s = new Soroban(cfg);
const payer = keypairFromCli('maven-payer');
const provider = keypairFromCli('maven-provider');
const commitment = generateIdentity(); // ed25519 commitment key, separate from the funding account
const commitmentRaw = Buffer.from(commitment.publicKey, 'hex');
const token = cfg.asset.contract;
const src = payer.publicKey();
const log = (...a: unknown[]) => console.log(...a);

const before = { payer: await tokenBalance(s, token, payer.publicKey(), src), provider: await tokenBalance(s, token, provider.publicKey(), src) };
log('balances before', before);

const DEPOSIT = 6400n;
const { channel, tx: openTx } = await openChannel(s, { factory: cfg.factory, token, funder: payer, commitmentKey: commitmentRaw, recipient: provider.publicKey(), amount: DEPOSIT, refundWaitingPeriod: 120 });
log('opened', channel, openTx.hash);
const st = await channelState(s, channel, src);
if (st.from !== payer.publicKey() || st.to !== provider.publicKey() || st.token !== token || st.deposited !== DEPOSIT) throw new Error(`channel state mismatch ${JSON.stringify(st, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
log('channel verified', { ...st, deposited: st.deposited.toString(), balance: st.balance.toString() });

// Two exact increments: pre-sign check = local bytes must equal the contract's prepare_commitment.
const commitments: { amount: string; sig: string; bytesMatch: boolean }[] = [];
for (const amount of [1200n, 1840n]) {
  const local = commitmentBytes(s.networkId, channel, amount);
  const remote = await prepareCommitment(s, channel, amount, src);
  const bytesMatch = local.equals(remote);
  if (!bytesMatch) throw new Error(`commitment bytes differ at ${amount}`);
  const sig = edSign(null, local, commitment.privateKey);
  commitments.push({ amount: amount.toString(), sig: sig.toString('hex'), bytesMatch });
  log('signed commitment', amount.toString(), 'bytes match prepare_commitment:', bytesMatch);
}

const last = commitments.at(-1)!;
const closeTx = await closeChannel(s, provider, channel, BigInt(last.amount), Buffer.from(last.sig, 'hex'));
log('closed', closeTx.hash);
const after = { payer: await tokenBalance(s, token, payer.publicKey(), src), provider: await tokenBalance(s, token, provider.publicKey(), src) };
const end = await channelState(s, channel, src);
log('balances after', after, 'channel withdrawn', end.withdrawn.toString(), 'balance', end.balance.toString());
const ok = after.provider - before.provider === 1840n && before.payer - after.payer === 1840n && end.withdrawn === 1840n && end.balance === 0n;
log(ok ? 'RECONCILED: provider +1840, funder net -1840, refund 4560' : 'MISMATCH');

mkdirSync(join(ROOT, 'runs'), { recursive: true });
const out = {
  network: cfg.network, token, factory: cfg.factory, channelWasmHash: cfg.channelWasmHash, vendorRev: cfg.vendor.rev,
  channel, commitmentKey: commitment.publicKey, deposit: DEPOSIT.toString(), commitments,
  txs: { open: openTx.hash, close: closeTx.hash },
  balances: { before: { payer: before.payer.toString(), provider: before.provider.toString() }, after: { payer: after.payer.toString(), provider: after.provider.toString() } },
  reconciled: ok,
};
writeFileSync(join(ROOT, 'runs', 'testnet-smoke.json'), JSON.stringify(out, null, 2));
void verifyMessage;
process.exit(ok ? 0 : 1);
