// Thin Soroban helpers over @stellar/stellar-sdk for the vendored one-way channel
// (stellar-experimental/one-way-channel) and its factory.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Address, BASE_FEE, Contract, Keypair, nativeToScVal, rpc, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';

export interface TestnetConfig {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  asset: { code: string; issuer: string; contract: string; decimals: number };
  identities: { payer: string; provider: string; operator: string };
  vendor: { repo: string; rev: string };
  channelWasmHash: string;
  factory: string;
}

export function loadTestnetConfig(path: string): TestnetConfig {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const STELLAR_BIN = process.platform === 'win32' ? 'C:\\Program Files (x86)\\Stellar CLI\\stellar.exe' : 'stellar';

/** Load a signing key from the Stellar CLI keystore. The secret never leaves this process. */
export function keypairFromCli(name: string): Keypair {
  const secret = execFileSync(STELLAR_BIN, ['keys', 'secret', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return Keypair.fromSecret(secret);
}

export interface TxResult {
  hash: string;
  ledger: number;
  returnValue: unknown;
}

export class Soroban {
  readonly server: rpc.Server;
  readonly passphrase: string;
  readonly networkId: Buffer;
  constructor(cfg: Pick<TestnetConfig, 'rpcUrl' | 'networkPassphrase'>) {
    this.server = new rpc.Server(cfg.rpcUrl);
    this.passphrase = cfg.networkPassphrase;
    this.networkId = createHash('sha256').update(cfg.networkPassphrase).digest();
  }

  private async build(source: string, contractId: string, method: string, args: xdr.ScVal[]) {
    const account = await this.server.getAccount(source);
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(60)
      .build();
  }

  /** Read-only call via simulation. */
  async read(contractId: string, method: string, args: xdr.ScVal[] = [], source?: string): Promise<unknown> {
    const tx = await this.build(source ?? Keypair.random().publicKey(), contractId, method, args).catch(async () => {
      // Simulation needs an existing source account; fall back to a known funded one.
      throw new Error('read() needs a funded source account');
    });
    const sim = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`simulate ${method} failed: ${(sim as any).error ?? 'unknown'}`);
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }

  /** Simulate, assemble, sign as the source account and submit; wait for the result. */
  async invoke(signer: Keypair, contractId: string, method: string, args: xdr.ScVal[] = []): Promise<TxResult> {
    const tx = await this.build(signer.publicKey(), contractId, method, args);
    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(signer);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw new Error(`send ${method} failed: ${JSON.stringify(sent.errorResult?.toXDR('base64'))}`);
    const final = await this.server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1000 });
    if (final.status !== 'SUCCESS') throw new Error(`${method} ${sent.hash} ended ${final.status}`);
    return { hash: sent.hash, ledger: final.ledger, returnValue: final.returnValue ? scValToNative(final.returnValue) : undefined };
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }
}

// ---- one-way channel -------------------------------------------------------

export const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
export const u32 = (v: number) => nativeToScVal(v, { type: 'u32' });
export const addr = (a: string) => Address.fromString(a).toScVal();
export const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));

/**
 * The exact bytes the channel verifies: XDR ScVal::Map of the `Commitment` struct
 * {amount, channel, domain: "chancmmt", network: sha256(passphrase)} (keys sorted).
 * Computed locally so the payer can check `prepare_commitment` before signing.
 */
export function commitmentBytes(networkId: Uint8Array, channel: string, amount: bigint): Buffer {
  const entry = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
  return xdr.ScVal.scvMap([
    entry('amount', i128(amount)),
    entry('channel', addr(channel)),
    entry('domain', xdr.ScVal.scvSymbol('chancmmt')),
    entry('network', xdr.ScVal.scvBytes(Buffer.from(networkId))),
  ]).toXDR();
}

export interface OpenChannelArgs {
  factory: string;
  token: string;
  funder: Keypair;
  commitmentKey: Uint8Array; // raw 32-byte ed25519 public key
  recipient: string;
  amount: bigint;
  refundWaitingPeriod: number; // ledgers
}

export async function openChannel(s: Soroban, a: OpenChannelArgs): Promise<{ channel: string; tx: TxResult }> {
  const salt = randomBytes(32);
  const tx = await s.invoke(a.funder, a.factory, 'open', [
    bytes(salt), addr(a.token), addr(a.funder.publicKey()), bytes(a.commitmentKey), addr(a.recipient), i128(a.amount), u32(a.refundWaitingPeriod),
  ]);
  return { channel: String(tx.returnValue), tx };
}

export interface ChannelState {
  token: string;
  from: string;
  to: string;
  refundWaitingPeriod: number;
  deposited: bigint;
  withdrawn: bigint;
  balance: bigint;
}

export async function channelState(s: Soroban, channel: string, source: string): Promise<ChannelState> {
  const r = (m: string) => s.read(channel, m, [], source);
  const [token, from, to, wait, deposited, withdrawn, balance] = await Promise.all([r('token'), r('from'), r('to'), r('refund_waiting_period'), r('deposited'), r('withdrawn'), r('balance')]);
  return { token: String(token), from: String(from), to: String(to), refundWaitingPeriod: Number(wait), deposited: BigInt(deposited as bigint), withdrawn: BigInt(withdrawn as bigint), balance: BigInt(balance as bigint) };
}

export async function prepareCommitment(s: Soroban, channel: string, amount: bigint, source: string): Promise<Buffer> {
  return Buffer.from((await s.read(channel, 'prepare_commitment', [i128(amount)], source)) as Uint8Array);
}

export async function tokenBalance(s: Soroban, token: string, who: string, source: string): Promise<bigint> {
  return BigInt((await s.read(token, 'balance', [addr(who)], source)) as bigint);
}

export const closeChannel = (s: Soroban, recipient: Keypair, channel: string, amount: bigint, sig: Uint8Array) =>
  s.invoke(recipient, channel, 'close', [i128(amount), xdr.ScVal.scvBytes(Buffer.from(sig))]);
export const settleChannel = (s: Soroban, recipient: Keypair, channel: string, amount: bigint, sig: Uint8Array) =>
  s.invoke(recipient, channel, 'settle', [i128(amount), xdr.ScVal.scvBytes(Buffer.from(sig))]);
export const closeStart = (s: Soroban, funder: Keypair, channel: string) => s.invoke(funder, channel, 'close_start', []);
export const refund = (s: Soroban, funder: Keypair, channel: string) => s.invoke(funder, channel, 'refund', []);
