// Synthetic fixture loading and prompt rendering. Expected labels live in a
// separate file and are never part of the generation input.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from './canonical.ts';
import { countTokens } from './tokenizer.ts';

export interface Fixture {
  id: string;
  dir: string;
  templateRevision: string;
  template: string;
  itemIds: string[];
  sources: Map<string, string>;
}

export function loadFixture(dir: string): Fixture {
  const meta = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf8')) as { id: string; templateRevision: string; itemIds: string[] };
  const template = readFileSync(join(dir, 'template.txt'), 'utf8');
  const sources = new Map<string, string>();
  for (const id of meta.itemIds) {
    const p = join(dir, 'sources', `${id}.txt`);
    if (existsSync(p)) sources.set(id, readFileSync(p, 'utf8'));
  }
  return { id: meta.id, dir, templateRevision: meta.templateRevision, template, itemIds: meta.itemIds, sources };
}

export function loadLabels(dir: string): Record<string, string> {
  return JSON.parse(readFileSync(join(dir, 'labels.json'), 'utf8'));
}

/** The exact input bytes the quote prices: template with every source inlined. */
export function renderInput(f: Fixture): string {
  const blocks = f.itemIds.map((id) => `### ${id}\n${(f.sources.get(id) ?? '').replace(/\r\n?/g, '\n').trimEnd()}`).join('\n\n');
  return f.template.replace(/\r\n?/g, '\n').replace('{{TICKETS}}', blocks);
}

export function inputTerms(f: Fixture) {
  const input = renderInput(f);
  return {
    input,
    inputDigest: sha256Hex(input),
    inputTokens: countTokens(input),
    templateDigest: sha256Hex(f.template.replace(/\r\n?/g, '\n')),
  };
}

/** The single-item prompt the repair route sees: only the failed item, schema and reason. */
export function renderRepairPrompt(itemId: string, source: string, reason: string): string {
  return [
    `Repair one record. Return exactly one JSON object {"id","status","evidence"}.`,
    `id must be ${JSON.stringify(itemId)}. evidence must quote the final decision sentence verbatim.`,
    `The previous candidate was rejected: ${reason}`,
    `### ${itemId}`,
    source.replace(/\r\n?/g, '\n').trimEnd(),
  ].join('\n');
}
