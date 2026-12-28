/**
 * A tool call's `arguments` as an object. Models often send a nested object as
 * a JSON string; anything that is not an object would reach the backend as a
 * malformed call, so it is refused here with a message the model can act on.
 */
export function toolArguments(value: unknown): Record<string, unknown> {
  let parsed = value ?? {};
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed || '{}');
    } catch {
      throw new Error('arguments must be a JSON object');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}
