import { describe, it, expect, jest } from '@jest/globals';
import type { Logger } from 'pino';
import { openAiSamplingHost } from '../../src/services/openai-compressor.js';
import { CompressionSampler } from '../../src/services/compression-sampler.js';

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

function respond(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

const params = {
  messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'Compress these' } }],
  maxTokens: 100,
  systemPrompt: 'You compress.',
};

describe('openAiSamplingHost', () => {
  it('posts a chat completion and returns the message text', async () => {
    const fetchFn = jest.fn<FetchFn>(async () =>
      respond(200, { choices: [{ message: { content: 'short' } }] })
    );
    const host = openAiSamplingHost(
      { url: 'http://localhost:11434/v1/', model: 'llama3.2', apiKey: 'k', headers: { 'x-extra': '1' } },
      fetchFn
    );

    expect(host.getClientCapabilities()).toEqual({ sampling: {} });
    await expect(host.createMessage(params)).resolves.toEqual({
      content: { type: 'text', text: 'short' },
    });

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
    expect(init.headers).toMatchObject({ authorization: 'Bearer k', 'x-extra': '1' });
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'llama3.2',
      messages: [
        { role: 'system', content: 'You compress.' },
        { role: 'user', content: 'Compress these' },
      ],
      max_tokens: 100,
      temperature: 0,
    });
  });

  it('omits the authorization header and system message when not given', async () => {
    const fetchFn = jest.fn<FetchFn>(async () =>
      respond(200, { choices: [{ message: { content: 'x' } }] })
    );
    await openAiSamplingHost({ url: 'http://h/v1', model: 'm' }, fetchFn).createMessage({
      ...params,
      systemPrompt: undefined,
    });

    const init = fetchFn.mock.calls[0][1];
    expect(init.headers).not.toHaveProperty('authorization');
    expect(JSON.parse(String(init.body)).messages).toHaveLength(1);
  });

  it.each([
    [respond(401, 'bad key'), 'returned 401: bad key'],
    [respond(200, 'not json'), 'non-JSON response'],
    [respond(200, { choices: [] }), 'no message content'],
  ])('reports a bad response clearly', async (response, message) => {
    const host = openAiSamplingHost({ url: 'http://h', model: 'm' }, async () => response);
    await expect(host.createMessage(params)).rejects.toThrow(message);
  });

  it('keeps what an address asks for behind the path it asks', async () => {
    const fetchFn = jest.fn<FetchFn>(async () => respond(200, { choices: [{ message: { content: 'x' } }] }));
    const config = { url: 'https://h.example/openai/v1/?api-version=2026-10-01', model: 'm' };
    await openAiSamplingHost(config, fetchFn).createMessage(params);
    expect(fetchFn.mock.calls[0][0]).toBe('https://h.example/openai/v1/chat/completions?api-version=2026-10-01');
  });

  it.each(['localhost:11434/v1', 'ollama', 'ftp://h/v1'])('says what is wrong with %p as an address', async (url) => {
    const fetchFn = jest.fn<FetchFn>();
    await expect(openAiSamplingHost({ url, model: 'm' }, fetchFn).createMessage(params)).rejects.toThrow(
      "The compressor's url in servers.json must start with http:// or https://"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  describe('credentials', () => {
    const config = {
      url: 'https://h.example/v1?key=query-secret',
      model: 'm',
      apiKey: 'sk-compressor-1',
      headers: { 'x-org-token': 'org-secret-1', authorization: 'Basic dXNlcjE6cGFzcw==' },
    };
    const secrets = /query-secret|sk-compressor|org-secret|dXNlcjE6cGFzcw/;
    const failure = async (fetchFn?: FetchFn, given = config): Promise<Error> =>
      openAiSamplingHost(given, fetchFn).createMessage(params).then(
        () => new Error('answered'),
        (error: Error) => error
      );

    it('are hidden where the endpoint quotes them, also where its answer is cut', async () => {
      const quoted = `${config.apiKey} ${config.headers['x-org-token']} ${config.headers.authorization} ?key=query-secret`;
      const refused = await failure(async () => respond(401, `Not accepted: ${quoted}`));
      expect(refused.message).toBe(
        'Compressor endpoint returned 401: Not accepted: [hidden] [hidden] [hidden] [hidden]'
      );
      const cut = await failure(async () => respond(401, `${'x'.repeat(190)}${config.apiKey}`));
      expect(cut.message).not.toMatch(/sk-/);
    });

    it('are hidden in what fetch and the parser say', async () => {
      const refusedByFetch = await failure(undefined, { ...config, url: 'https://user1:pass-word-1@h.example/v1' });
      expect(refusedByFetch.message).toContain('https://[hidden]:[hidden]@h.example/v1/chat/completions');

      const notJson = await failure(async () => respond(200, config.apiKey));
      expect(notJson.message).toBe('Compressor endpoint returned a non-JSON response');
      expect(String(notJson.cause)).toMatch(/JSON/);
      expect(String(notJson.cause)).not.toMatch(secrets);
    });
  });

  it('says why the endpoint cannot be reached', async () => {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const host = openAiSamplingHost({ url: 'http://localhost:11434/v1', model: 'llama3.2' }, () =>
      Promise.reject(new TypeError('fetch failed', { cause }))
    );
    await expect(host.createMessage(params)).rejects.toThrow('fetch failed: connect ECONNREFUSED 127.0.0.1:11434');
  });

  it('times out a request that never answers', async () => {
    const fetchFn: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    const host = openAiSamplingHost({ url: 'http://h', model: 'm', timeout: 0.05 }, fetchFn);
    await expect(host.createMessage(params)).rejects.toThrow('timed out after 0.05s');
  });

  it('waits when its limit is longer than a timer can be', async () => {
    const fetchFn: FetchFn = async (_url, init) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (init.signal?.aborted) throw new Error('gave up at once');
      return respond(200, { choices: [{ message: { content: 'short' } }] });
    };
    const host = openAiSamplingHost({ url: 'http://h', model: 'm', timeout: 2_592_000 }, fetchFn);
    await expect(host.createMessage(params)).resolves.toMatchObject({ content: { text: 'short' } });
  });

  it('drives the existing compression sampler end to end', async () => {
    const fetchFn = jest.fn<FetchFn>(async () =>
      respond(200, {
        choices: [
          {
            message: {
              content: '[{"serverName":"fs","toolName":"read_file","description":"Read a file."}]',
            },
          },
        ],
      })
    );
    const logger = { debug: jest.fn(), warn: jest.fn() } as unknown as Logger;
    const sampler = new CompressionSampler(logger, openAiSamplingHost({ url: 'http://h', model: 'm' }, fetchFn));

    const result = await sampler.compress([
      { serverName: 'fs', toolName: 'read_file', description: 'Read the complete contents of a file.' },
    ]);

    expect(result.descriptions).toEqual([
      { serverName: 'fs', toolName: 'read_file', description: 'Read a file.' },
    ]);
  });
});

describe('openAiSamplingHost defaults', () => {
  it('uses the global fetch when none is given', () => {
    expect(openAiSamplingHost({ url: 'http://h', model: 'm' }).getClientCapabilities()).toEqual({ sampling: {} });
  });
});

