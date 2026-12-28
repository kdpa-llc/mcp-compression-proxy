/**
 * Where to cut a text at: there, or one further when that is in the middle of
 * a character that takes two code units, as most emoji do. Half of one is not
 * valid text, and an API may refuse the whole conversation that holds it.
 */
export function wholeCut(text: string, at: number): number {
  return (text.codePointAt(at - 1) ?? 0) > 0xffff ? at + 1 : at;
}

/** About the first `length` characters of a text. */
export function beginning(text: string, length: number): string {
  return text.slice(0, wholeCut(text, length));
}
