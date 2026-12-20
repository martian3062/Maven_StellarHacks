// Pinned billing tokenizer. Part of the frozen quote: both sides count with this
// exact revision. It is a billing unit, not a model vocabulary; the seller prices
// the difference into the quote (PRD §3).
export const TOKENIZER_ID = 'maven-lex-v1';

const PIECE = /[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu;

export function countTokens(text: string): number {
  let n = 0;
  for (const _ of text.matchAll(PIECE)) n++;
  return n;
}
