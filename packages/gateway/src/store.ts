// Gateway durable state: one transactional SQLite database per actor (PRD §7).
import { DatabaseSync } from 'node:sqlite';

export class GatewayStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS quotes (digest TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, quote_digest TEXT NOT NULL, payer TEXT NOT NULL, channel TEXT NOT NULL UNIQUE,
        deposit TEXT NOT NULL, highest_voucher TEXT, closed TEXT);
      CREATE TABLE IF NOT EXISTS attempts (
        session TEXT NOT NULL, seq INTEGER NOT NULL, item TEXT NOT NULL, attempt INTEGER NOT NULL, route TEXT NOT NULL,
        candidate BLOB NOT NULL, digest TEXT NOT NULL, tokens INTEGER NOT NULL,
        PRIMARY KEY (session, seq));
      CREATE TABLE IF NOT EXISTS decisions (
        session TEXT NOT NULL, seq INTEGER NOT NULL, request_digest TEXT NOT NULL, response TEXT NOT NULL,
        PRIMARY KEY (session, seq));
    `);
  }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
