// Channel commitments. P0 runs a clearly labeled MOCK channel: the payer signs a
// cumulative amount with its ed25519 key, exactly the shape a one-way channel
// commitment takes (network, channel, amount, domain). The Stellar binding replaces
// this module without changing callers.
import { signMessage, verifyMessage, type Identity } from './keys.ts';
import { fmt, parseAmount } from './money.ts';

export const MOCK_CHANNEL_DOMAIN = 'maven-mock-channel-v1';

export interface Voucher {
  channel: string;
  amount: string; // cumulative
  signature: string;
}

export function commitmentMessage(network: string, channel: string, amount: string) {
  return { domain: MOCK_CHANNEL_DOMAIN, network, channel, amount };
}

export function signVoucher(payer: Identity, network: string, channel: string, amount: bigint): Voucher {
  const a = fmt(amount);
  return { channel, amount: a, signature: signMessage(payer, commitmentMessage(network, channel, a)) };
}

export function verifyVoucher(payerKey: string, network: string, v: Voucher): boolean {
  try {
    parseAmount(v.amount);
  } catch {
    return false;
  }
  return verifyMessage(payerKey, commitmentMessage(network, v.channel, v.amount), v.signature);
}

/** In-memory stand-in for the Soroban one-way channel. Labeled mock everywhere it appears. */
export class MockChannel {
  readonly id: string;
  readonly network: string;
  readonly payer: string;
  readonly recipient: string;
  readonly deposit: bigint;
  withdrawn = 0n;
  refunded = 0n;
  closed = false;
  readonly txs: string[] = [];

  constructor(opts: { id: string; network: string; payer: string; recipient: string; deposit: bigint }) {
    this.id = opts.id;
    this.network = opts.network;
    this.payer = opts.payer;
    this.recipient = opts.recipient;
    this.deposit = opts.deposit;
    this.txs.push(`mock-open:${this.id}`);
  }

  close(v: Voucher | null): { withdrawn: bigint; refunded: bigint } {
    if (this.closed) return { withdrawn: this.withdrawn, refunded: this.refunded };
    let amount = 0n;
    if (v) {
      if (v.channel !== this.id || !verifyVoucher(this.payer, this.network, v)) throw new Error('invalid voucher for close');
      amount = parseAmount(v.amount);
      if (amount > this.deposit) throw new Error('voucher exceeds deposit');
    }
    this.withdrawn = amount;
    this.refunded = this.deposit - amount;
    this.closed = true;
    this.txs.push(`mock-close:${this.id}:${fmt(amount)}`, `mock-refund:${this.id}:${fmt(this.refunded)}`);
    return { withdrawn: this.withdrawn, refunded: this.refunded };
  }
}

/** In-process stand-in for the network: the payer funds here, the gateway reads here. */
export class MockChain {
  readonly network: string;
  private readonly channels = new Map<string, MockChannel>();
  private n = 0;
  constructor(network = 'mock-testnet') {
    this.network = network;
  }
  open(opts: { payer: string; recipient: string; deposit: bigint }): MockChannel {
    const id = `mockch_${(++this.n).toString().padStart(4, '0')}_${opts.payer.slice(0, 8)}`;
    const ch = new MockChannel({ id, network: this.network, ...opts });
    this.channels.set(id, ch);
    return ch;
  }
  get(id: string): MockChannel | undefined {
    return this.channels.get(id);
  }
}
