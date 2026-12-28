import type { CompressorConfig } from '../config/schema.js';
import { withReason } from '../utils/connection-error.js';
import { connectionSecrets, redactError } from '../utils/redact.js';
import { LONGEST_TIMEOUT_MS } from '../utils/settled-within.js';
import { beginning } from '../utils/whole-cut.js';
import type { SamplingHost, SamplingResult } from './compression-sampler.js';

export const DEFAULT_COMPRESSOR_TIMEOUT_SECONDS = 120;

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

/** Where to ask. What follows a "?" stays last: hosted APIs take a version or a key there. */
function completionsUrl(base: string): string {
  const url = URL.canParse(base) ? new URL(base) : undefined;
  if (!url || !/^https?:$/.test(url.protocol)) {
    throw new Error("The compressor's url in servers.json must start with http:// or https://");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  return url.href;
}

/**
 * A SamplingHost backed by an OpenAI-compatible chat completions endpoint.
 *
 * MCP sampling is deprecated in the 2026-07-28 specification and many clients
 * never offered it, which left compression to a manual round trip through the
 * agent. Any endpoint that speaks /chat/completions - Ollama, LM Studio, vLLM,
 * llama.cpp's server or a hosted API - can write the descriptions instead,
 * reusing the same prompt, batching and validation as sampling.
 */
export function openAiSamplingHost(config: CompressorConfig, fetchFn: FetchFn = fetch): SamplingHost {
  // What fails reaches the log and the agent, and both fetch and the endpoint may quote these.
  const secrets = connectionSecrets({
    url: config.url,
    headers: { ...config.headers, ...(config.apiKey ? { 'api key': config.apiKey } : {}) },
  });
  const timeoutMs = Math.min((config.timeout ?? DEFAULT_COMPRESSOR_TIMEOUT_SECONDS) * 1000, LONGEST_TIMEOUT_MS);

  return {
    getClientCapabilities: () => ({ sampling: {} }),

    async createMessage(params): Promise<SamplingResult> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(completionsUrl(config.url), {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
            ...config.headers,
          },
          body: JSON.stringify({
            model: config.model,
            messages: [
              ...(params.systemPrompt ? [{ role: 'system', content: params.systemPrompt }] : []),
              ...params.messages.map((message) => ({
                role: message.role,
                content: message.content.text,
              })),
            ],
            max_tokens: params.maxTokens,
            temperature: 0,
          }),
        }).catch((error) => {
          throw withReason(error);
        });

        const body = await response.text();
        if (!response.ok) {
          // Cleaned before it is cut, which could leave half of a key.
          const said = beginning(String(redactError(body, secrets)), 200);
          throw new Error(`Compressor endpoint returned ${response.status}: ${said}`);
        }

        let text: unknown;
        try {
          text = (JSON.parse(body) as { choices?: Array<{ message?: { content?: unknown } }> })
            .choices?.[0]?.message?.content;
        } catch (error) {
          throw new Error('Compressor endpoint returned a non-JSON response', { cause: error });
        }
        if (typeof text !== 'string') {
          throw new Error('Compressor endpoint response had no message content');
        }
        return { content: { type: 'text', text } };
      } catch (error) {
        if ((error as { name?: string }).name === 'AbortError') {
          throw new Error(`Compressor endpoint timed out after ${timeoutMs / 1000}s`, {
            cause: error,
          });
        }
        throw redactError(error, secrets);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
