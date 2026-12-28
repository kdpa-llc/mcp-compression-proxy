import { splitWords } from './text.js';

/** At least this much alike, from 0 to 1. "serach" is 0.4 like "search". */
const MIN_LIKENESS = 0.4;
const MAX_NAMES = 3;

/** Pairs of neighbouring letters, word by word, so that word order does not matter. */
function letterPairs(name: string): string[] {
  return splitWords(name).flatMap((word) =>
    word.length === 1 ? [word] : Array.from({ length: word.length - 1 }, (_, at) => word.slice(at, at + 2))
  );
}

function likeness(left: string[], right: string[]): number {
  const unmatched = [...right];
  const shared = left.filter((pair) => {
    const at = unmatched.indexOf(pair);
    if (at !== -1) unmatched.splice(at, 1);
    return at !== -1;
  });
  return (2 * shared.length) / Math.max(1, left.length + right.length);
}

/** The names most like a wrong one: misspelled, cased or ordered differently, or with a word missing. */
export function nearestNames(wanted: string, names: string[]): string[] {
  const pairs = letterPairs(wanted);
  return names
    .map((name) => ({ name, score: likeness(pairs, letterPairs(name)) }))
    .filter(({ score }) => score >= MIN_LIKENESS)
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_NAMES)
    .map(({ name }) => name);
}

/** " Did you mean 'a' or 'b'?", to follow an error; empty when nothing is close. */
export function didYouMean(wanted: string, names: string[]): string {
  const nearest = nearestNames(wanted, names).map((name) => `'${name}'`);
  return nearest.length === 0 ? '' : ` Did you mean ${nearest.join(' or ')}?`;
}

const MAX_LISTED = 20;

/** What to say about a server that is not in the configuration. */
export function unknownServer(name: string, configured: string[]): string {
  const known = configured.slice(0, MAX_LISTED).join(', ') + (configured.length > MAX_LISTED ? ', ...' : '');
  const hint =
    didYouMean(name, configured) || (known ? ` Configured: ${known}.` : ' No servers are configured.');
  return `Server '${name}' is not configured.${hint}`;
}
