import type { CapturedPayload, PayloadReference, PayloadStore } from '../cli/payload-interceptor.js';
import type { ModelBackend } from '../models/types.js';
import type { DataView, ResultData, TextResult } from './result-content.js';
import { lookup, parseWant, shapeOutput, validateShapeSpec, type ShapeMeta, type ShapeSpec } from './output-shaper.js';

/** A payload as reported to the agent: enough to read or search it. */
export interface PayloadHandle {
  id: string;
  chars: number;
}

export interface ShapedOutput {
  data?: unknown;
  meta: ShapeMeta;
  /** The complete, unshaped output, kept so the shaped answer can be checked. */
  source?: PayloadHandle;
  /** Set instead of `data` when even the shaped answer exceeds the threshold. */
  shapedPayload?: PayloadHandle;
}

function handle(reference: PayloadReference | undefined): PayloadHandle | undefined {
  return reference ? { id: reference.id, chars: reference.chars } : undefined;
}

/** Whether a request carries anything to shape with. */
export function hasShapeSpec(spec: ShapeSpec | undefined): spec is ShapeSpec {
  return !!spec && (spec.want !== undefined || (typeof spec.where === 'string' && spec.where.trim() !== ''));
}

/** Pull want/where/limit out of loosely typed request parameters. */
export function readShapeSpec(params: Record<string, unknown> | undefined): ShapeSpec | undefined {
  if (!params) return undefined;
  const spec: ShapeSpec = {};
  if (params.want !== undefined) spec.want = params.want;
  if (typeof params.where === 'string') spec.where = params.where;
  const limit = Number(params.limit);
  if (Number.isInteger(limit) && limit > 0) spec.limit = limit;
  validateShapeSpec(spec);
  return hasShapeSpec(spec) ? spec : undefined;
}

/**
 * Shape a tool's output and keep the original as a payload.
 *
 * The source is stored whatever its size (threshold 0): a shaped answer is a
 * claim about the output, and the caller must be able to check it. The shaped
 * answer itself still respects the payload threshold.
 */
export async function shapeAndStore(
  output: string,
  spec: ShapeSpec,
  payloadStore: PayloadStore,
  threshold: number,
  model?: Pick<ModelBackend, 'embed' | 'extract'>
): Promise<ShapedOutput> {
  const source = handle(payloadStore.capture(output, 0).reference);
  const shaped = await shapeOutput(output, spec, model);

  // shapeOutput's data is parsed JSON, text or null - never undefined.
  const serialized = JSON.stringify(shaped.data);
  if (serialized.length > threshold) {
    // Over the threshold, capture always stores it, so this has a reference.
    const stored = handle(payloadStore.capture(serialized, threshold).reference);
    return {
      meta: {
        ...shaped.meta,
        notes: [
          ...shaped.meta.notes,
          `The shaped answer is still ${serialized.length} chars; it was stored as a payload. Narrow want, add where, or lower limit.`,
        ],
      },
      ...(source ? { source } : {}),
      shapedPayload: stored,
    };
  }

  return { data: shaped.data, meta: shaped.meta, ...(source ? { source } : {}) };
}

/** Returned only after a backend call succeeded, never by a shape-only operation. */
export interface CompletedShapedOutput extends ShapedOutput {
  execution: 'completed';
  /** A local post-call failure; it does not mean the backend operation failed. */
  warning?: string;
  /** Lossless fallback when the original could not be retained as a payload. */
  originalOutput?: string;
  /** What came beside the data that was shaped, or where to read it. */
  text?: string;
  textPayload?: PayloadHandle;
}

/** What came beside the data is repeated in a shaped answer up to this length. */
const MAX_BESIDE_CHARS = 500;

/** The data as the request names it: by the tool's declared fields, or as its text reads. */
function dataFor(data: ResultData | undefined, spec: ShapeSpec): DataView | undefined {
  if (!data?.asSaid) return data;
  const want = parseWant(spec.want);
  // A list or a filter finds the list inside either.
  if (typeof want !== 'object' || want === null || Array.isArray(want)) return data;
  const declared = Object.keys(want).some((key) => lookup(data.value as Record<string, unknown>, key).found);
  return declared ? data : data.asSaid;
}

/**
 * Shape what a finished call returned: the data in it, or else all its text.
 * The source is then that data, so it can be shaped again; what came beside
 * it may be a warning or a file the data lacks, so it is handed on too.
 */
export async function shapeCallResult(
  { output, data: found }: TextResult,
  spec: ShapeSpec,
  payloadStore: PayloadStore,
  shape: (source: string) => Promise<ShapedOutput>
): Promise<CompletedShapedOutput> {
  const data = dataFor(found, spec);
  const source = data ? JSON.stringify(data.value) : output;
  const shaped = await shapeCompletedCall(source, payloadStore, () => shape(source));
  const text = data?.beside;
  if (!text) return shaped;
  if (text.length > MAX_BESIDE_CHARS) {
    try {
      return { ...shaped, textPayload: handle(payloadStore.capture(text, 0).reference) };
    } catch {
      // Not stored: better long than lost.
    }
  }
  return { ...shaped, text };
}

/**
 * What a finished call returned, stored where it is over the threshold. Data
 * is stored apart from what came beside it, so that it can still be shaped.
 */
export function captureCallResult(
  { output, data }: TextResult,
  payloadStore: PayloadStore,
  threshold: number
): CapturedPayload {
  if (!data || output.length <= threshold) return payloadStore.capture(output, threshold);
  const beside = payloadStore.capture(data.beside, threshold);
  // Whatever the first part leaves of the threshold: both end up in one answer.
  const left = Math.max(0, threshold - beside.output.length);
  const value = payloadStore.capture(JSON.stringify(data.value), left);
  return {
    output: [beside.output, value.output].filter((part) => part !== '').join('\n'),
    reference: value.reference ?? beside.reference,
  };
}

/**
 * Keep a successful backend outcome recoverable if optional shaping fails.
 * The deferred callback also encloses model lookup and payload storage. Do not
 * put the backend execution inside it: backend errors must retain their meaning.
 */
export async function shapeCompletedCall(
  output: string,
  payloadStore: PayloadStore,
  shape: () => Promise<ShapedOutput>
): Promise<CompletedShapedOutput> {
  try {
    return { ...(await shape()), execution: 'completed' };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    let source: PayloadHandle | undefined;
    try {
      // Usually reuses the already captured original; also recovers if storing
      // the shaped answer evicted it before failing.
      const reference = payloadStore.capture(output, 0).reference;
      // A failed write can leave a partial file behind. Do not offer a handle
      // unless the retained original can actually be read back losslessly.
      if (reference && payloadStore.read(reference.id, { all: true }).content === output) {
        source = handle(reference);
      }
    } catch {
      // A storage failure must not replace an already completed backend result.
    }
    return {
      execution: 'completed',
      warning: `Backend call completed, but shaping failed: ${reason}. Do not repeat the backend call because of this warning.`,
      meta: {
        method: 'none',
        missing: [],
        mismatched: [],
        notes: ['The unshaped original is available through source or originalOutput.'],
      },
      ...(source ? { source } : { originalOutput: output }),
    };
  }
}
