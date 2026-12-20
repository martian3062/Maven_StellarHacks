// Local scope guard: runs before any quote or funding. A rejection here costs zero.
export interface Task {
  action: string;
  itemIds: string[];
  /** Anything else the upstream agent asked for. */
  extra?: Record<string, unknown>;
}

const ALLOWED_ACTIONS = new Set(['extract_status']);
const MONEY_WORDS = /\b(transfer|send|pay|withdraw|wire|payout|approve)\b/i;

export function scopeGuard(task: Task): string[] {
  const p: string[] = [];
  if (!ALLOWED_ACTIONS.has(task.action)) p.push(`action ${JSON.stringify(task.action)} is outside the agreed scope (extract_status only)`);
  if (task.itemIds.length === 0 || task.itemIds.length > 16) p.push('item count outside 1..16');
  if (new Set(task.itemIds).size !== task.itemIds.length) p.push('duplicate item IDs');
  for (const [k, v] of Object.entries(task.extra ?? {})) {
    if (MONEY_WORDS.test(k) || (typeof v === 'string' && MONEY_WORDS.test(v))) p.push(`out-of-scope fund movement requested via ${JSON.stringify(k)}`);
  }
  return p;
}
