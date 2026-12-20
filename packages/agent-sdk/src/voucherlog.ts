// Payer-side durable state. The exact pending voucher is written before it is sent,
// so a crash after signing resubmits the same bytes instead of guessing.
import { DatabaseSync } from 'node:sqlite';

export class VoucherLog {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS vouchers (
        session TEXT NOT NULL, seq INTEGER NOT NULL, item TEXT NOT NULL, amount TEXT NOT NULL,
        request TEXT NOT NULL, state TEXT NOT NULL, ack TEXT, PRIMARY KEY (session, seq));
    `);
  }
  pending(session: string, seq: number, item: string, amount: string, request: string) {
    this.db.prepare('INSERT INTO vouchers (session, seq, item, amount, request, state) VALUES (?, ?, ?, ?, ?, ?)').run(session, seq, item, amount, request, 'pending');
  }
  acked(session: string, seq: number, ack: string) {
    this.db.prepare("UPDATE vouchers SET state = 'acked', ack = ? WHERE session = ? AND seq = ?").run(ack, session, seq);
  }
  unacked(session: string): { seq: number; request: string }[] {
    return this.db.prepare("SELECT seq, request FROM vouchers WHERE session = ? AND state = 'pending' ORDER BY seq").all(session) as any;
  }
}
