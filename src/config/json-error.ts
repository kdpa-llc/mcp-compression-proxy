/** How much of the text around a mistake JSON.parse quotes, on either side. */
const QUOTED_CHARS = 10;

/**
 * Say what is wrong with a JSON file without quoting it. The parser's own
 * message repeats the characters around the mistake, and in a config file
 * those may be a token; the line is what finds the mistake anyway.
 */
export function describeJsonError({ message }: SyntaxError, content: string): string {
  const quoting =
    /^(Unexpected token '[\s\S]{1,2}'), (\.{3})?"([\s\S]*)"(?:\.{3})? is not valid JSON$/.exec(message);
  if (!quoting) return message.includes('"') ? 'not valid JSON' : message;

  const [, mistake, cut, quoted] = quoting;
  const start = content.indexOf(quoted);
  // The same characters elsewhere: better no line than the wrong one.
  if (start !== content.lastIndexOf(quoted)) return mistake;
  // Quoted from the start of the file, the mistake is where the quote ends.
  const offset = cut ? QUOTED_CHARS : Math.max(0, quoted.length - QUOTED_CHARS);
  return `${mistake} near line ${content.slice(0, start + offset).split('\n').length}`;
}
