// Two named generation routes. P0 ships deterministic MOCK routes that replay
// fixture scenarios; a live model adapter implements the same interface.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface GenerationRoute {
  name: string;
  mode: 'mock' | 'live';
  generate(req: { itemId: string; attempt: number; prompt: string }): Promise<string>;
}

export function mockRoutes(fixtureDir: string, scenario: string): GenerationRoute[] {
  const all = JSON.parse(readFileSync(join(fixtureDir, 'scenarios.json'), 'utf8'));
  const sc = all[scenario];
  if (!sc) throw new Error(`unknown scenario ${scenario}`);
  const make = (name: string, table: Record<string, string>): GenerationRoute => ({
    name,
    mode: 'mock',
    async generate({ itemId }) {
      const out = table[itemId];
      if (out === undefined) throw new Error(`mock route ${name} has no output for ${itemId}`);
      return out;
    },
  });
  return [make('primary', sc.primary), make('repair', sc.repair ?? {})];
}
