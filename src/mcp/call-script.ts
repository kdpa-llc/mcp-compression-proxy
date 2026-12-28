import {
  DEFAULT_PAYLOAD_THRESHOLD,
  type OutputReader,
  type PayloadReference,
  type PayloadStore,
} from '../cli/payload-interceptor.js';
import type { ShapeSpec } from '../services/output-shaper.js';
import type { TextResult } from '../services/result-content.js';
import {
  captureCallResult,
  readShapeSpec,
  shapeCallResult,
  type CompletedShapedOutput,
  type ShapedOutput,
} from '../services/shaped-call.js';
import { CallCancelledError } from './client-manager.js';

export const MAX_CALL_SCRIPT_STEPS = 20;

export interface CallScriptStep {
  id: string;
  server: string;
  tool: string;
  arguments?: Record<string, unknown>;
  continueOnError?: boolean;
  /** Shape this step's reported output; see services/output-shaper.ts. */
  want?: unknown;
  /** Keep only the items of this step's output relevant to this text. */
  where?: string;
  limit?: number;
}

export interface CallScriptStepResult {
  id: string;
  server: string;
  tool: string;
  output: string;
  isError?: boolean;
  payload?: PayloadReference;
  /** Present when the step asked for want/where. */
  shaped?: CompletedShapedOutput;
}

/** Shapes a step's output; supplied by the caller, which owns the model. */
export type ScriptOutputShaper = (output: string, spec: ShapeSpec) => Promise<ShapedOutput>;

export interface CallScriptResult {
  steps: CallScriptStepResult[];
  stoppedAt?: string;
}

export type ScriptCallExecutor = (
  server: string,
  tool: string,
  args: Record<string, unknown>
) => Promise<TextResult>;

export interface CallScriptOptions {
  /** Aborted when whoever asked for the script stops waiting; no further step starts. */
  signal?: AbortSignal;
  /** Called between steps with how many are done and the last of them. */
  onStep?: (done: number, step: CallScriptStep) => void;
  /** Who reads the result, and so how it is told to read on in a stored output. */
  reader?: OutputReader;
}

/** What a finished step offers to references from later ones. */
interface PriorResult {
  value: unknown;
  /** Data a pointer goes into before the text's own, in the order to try. */
  data: Array<object | undefined>;
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveJsonPointer(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/')) {
    throw new Error(`JSON Pointer must be empty or start with "/": "${pointer}"`);
  }

  let current = value;
  for (const rawSegment of pointer.slice(1).split('/')) {
    const segment = decodePointerSegment(rawSegment);

    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) {
        throw new Error(`JSON Pointer array index is invalid: "${segment}"`);
      }
      const index = Number(segment);
      if (index >= current.length) {
        throw new Error(`JSON Pointer array index is out of range: ${index}`);
      }
      current = current[index];
      continue;
    }

    if (typeof current === 'object' && current !== null) {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) {
        throw new Error(`JSON Pointer property not found: "${segment}"`);
      }
      current = (current as Record<string, unknown>)[segment];
      continue;
    }

    throw new Error(`JSON Pointer cannot traverse through "${segment}"`);
  }

  return current;
}

function resolveReference(
  reference: string,
  priorResults: Map<string, PriorResult>
): unknown {
  const hashIndex = reference.indexOf('#');
  const stepId = hashIndex === -1 ? reference : reference.slice(0, hashIndex);
  const pointer = hashIndex === -1 ? '' : reference.slice(hashIndex + 1);
  const prior = priorResults.get(stepId);
  if (!prior) {
    throw new Error(`Unknown prior step "${stepId}" in reference "${reference}"`);
  }
  // The whole step is its text. A pointer needs data to point into, which may
  // have come in two forms with not quite the same fields.
  if (pointer === '') return prior.value;
  const failures: unknown[] = [];
  for (const source of [...prior.data, prior.value]) {
    if (source === undefined) continue;
    try {
      return resolveJsonPointer(source, pointer);
    } catch (error) {
      failures.push(error);
    }
  }
  throw failures[0];
}

function resolveReferences(
  value: unknown,
  priorResults: Map<string, PriorResult>
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveReferences(item, priorResults));
  }

  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value);
    if (
      entries.length === 1 &&
      entries[0][0] === '$ref' &&
      typeof entries[0][1] === 'string'
    ) {
      return resolveReference(entries[0][1], priorResults);
    }

    return Object.fromEntries(
      entries.map(([key, nested]) => [
        key,
        resolveReferences(nested, priorResults),
      ])
    );
  }

  return value;
}

function parseOutput(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Execute a bounded, declarative call chain.
 *
 * References use {"$ref":"stepId#/json/pointer"} and can only target earlier
 * steps. No arbitrary JavaScript or shell is evaluated.
 */
export async function runCallScript(
  steps: CallScriptStep[],
  execute: ScriptCallExecutor,
  payloadStore: PayloadStore,
  payloadThreshold = DEFAULT_PAYLOAD_THRESHOLD,
  shape?: ScriptOutputShaper,
  options: CallScriptOptions = {}
): Promise<CallScriptResult> {
  if (steps.length > MAX_CALL_SCRIPT_STEPS) {
    throw new Error(`Call scripts may contain at most ${MAX_CALL_SCRIPT_STEPS} steps`);
  }

  const ids = new Set<string>();
  const shapes = new Map<string, ShapeSpec | undefined>();
  for (const step of steps) {
    if (!isName(step?.id)) {
      throw new Error('Every call script step requires a non-empty id');
    }
    if (!isName(step.server) || !isName(step.tool)) {
      throw new Error(`Step "${step.id}" requires non-empty server and tool names`);
    }
    // null means no arguments, as it does when the step runs.
    if (typeof (step.arguments ?? {}) !== 'object' || Array.isArray(step.arguments)) {
      throw new Error(`Arguments for step "${step.id}" must be an object`);
    }
    if (ids.has(step.id)) {
      throw new Error(`Duplicate script step id: "${step.id}"`);
    }
    ids.add(step.id);
    // Validate every shape before the first step can have an external effect.
    shapes.set(step.id, readShapeSpec(step as unknown as Record<string, unknown>));
  }

  const priorResults = new Map<string, PriorResult>();
  const results: CallScriptStepResult[] = [];

  for (const step of steps) {
    // continueOnError covers a step that failed, not a script nobody wants.
    if (options.signal?.aborted) throw new CallCancelledError();
    if (results.length > 0) options.onStep?.(results.length, steps[results.length - 1]);
    let resolvedArguments: Record<string, unknown>;
    try {
      const resolved = resolveReferences(
        step.arguments ?? {},
        priorResults
      );
      if (
        typeof resolved !== 'object' ||
        resolved === null ||
        Array.isArray(resolved)
      ) {
        throw new Error(`Arguments for step "${step.id}" must resolve to an object`);
      }
      resolvedArguments = resolved as Record<string, unknown>;
    } catch (error) {
      const output = error instanceof Error ? error.message : String(error);
      results.push({
        id: step.id,
        server: step.server,
        tool: step.tool,
        output,
        isError: true,
      });
      if (!step.continueOnError) {
        return { steps: results, stoppedAt: step.id };
      }
      priorResults.set(step.id, { value: output, data: [] });
      continue;
    }

    try {
      const callResult = await execute(
        step.server,
        step.tool,
        resolvedArguments
      );
      // References always see the full output, so a later step can use any
      // field even when this step's report was narrowed.
      priorResults.set(step.id, {
        value: parseOutput(callResult.text ?? callResult.output),
        data: [callResult.data?.value, callResult.alternative?.value],
      });
      const spec = shapes.get(step.id);
      if (spec && shape && !callResult.isError) {
        const shaped = await shapeCallResult(
          callResult,
          spec,
          payloadStore,
          (source) => shape(source, spec),
          options.reader
        );
        results.push({
          id: step.id,
          server: step.server,
          tool: step.tool,
          output: shaped.data === undefined ? '' : JSON.stringify(shaped.data),
          isError: callResult.isError,
          shaped,
        });
      } else {
        const captured = captureCallResult(callResult, payloadStore, payloadThreshold, options.reader);
        results.push({
          id: step.id,
          server: step.server,
          tool: step.tool,
          output: captured.output,
          isError: callResult.isError,
          payload: captured.reference,
        });
      }

      if (callResult.isError && !step.continueOnError) {
        return { steps: results, stoppedAt: step.id };
      }
    } catch (error) {
      if (error instanceof CallCancelledError) throw error;
      const output = error instanceof Error ? error.message : String(error);
      results.push({
        id: step.id,
        server: step.server,
        tool: step.tool,
        output,
        isError: true,
      });
      if (!step.continueOnError) {
        return { steps: results, stoppedAt: step.id };
      }
      priorResults.set(step.id, { value: output, data: [] });
    }
  }

  return { steps: results };
}
