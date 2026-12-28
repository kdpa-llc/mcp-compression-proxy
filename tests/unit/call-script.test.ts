import { describe, expect, it, jest } from '@jest/globals';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import { runCallScript } from '../../src/mcp/call-script.js';
import { CallCancelledError } from '../../src/mcp/client-manager.js';

const view = (value: object) => ({ value, json: JSON.stringify(value), beside: '' });

describe('runCallScript', () => {
  it('executes sequential calls and resolves JSON Pointer references', async () => {
    const execute = jest.fn(async (
      _server: string,
      tool: string,
      args: Record<string, unknown>
    ) => {
      if (tool === 'search') {
        return {
          output: JSON.stringify({ results: [{ url: 'https://example.test/doc' }] }),
        };
      }
      return { output: JSON.stringify({ received: args }) };
    });

    const result = await runCallScript(
      [
        {
          id: 'search',
          server: 'docs',
          tool: 'search',
          arguments: { query: 'topic' },
        },
        {
          id: 'read',
          server: 'docs',
          tool: 'read',
          arguments: {
            url: { $ref: 'search#/results/0/url' },
          },
        },
      ],
      execute,
      new PayloadStore()
    );

    expect(result.stoppedAt).toBeUndefined();
    expect(execute).toHaveBeenNthCalledWith(
      2,
      'docs',
      'read',
      { url: 'https://example.test/doc' }
    );
    expect(result.steps).toHaveLength(2);
  });

  it('stops after an error unless continueOnError is set', async () => {
    const stopExecute = jest.fn(async (_server: string, tool: string) => ({
      output: tool === 'fail' ? 'failed' : 'ok',
      isError: tool === 'fail',
    }));

    const stopped = await runCallScript(
      [
        { id: 'first', server: 's', tool: 'fail' },
        { id: 'second', server: 's', tool: 'next' },
      ],
      stopExecute,
      new PayloadStore()
    );

    expect(stopped.stoppedAt).toBe('first');
    expect(stopExecute).toHaveBeenCalledTimes(1);

    const continueExecute = jest.fn(async (_server: string, tool: string) => ({
      output: tool === 'fail' ? 'failed' : 'ok',
      isError: tool === 'fail',
    }));
    const continued = await runCallScript(
      [
        {
          id: 'first',
          server: 's',
          tool: 'fail',
          continueOnError: true,
        },
        { id: 'second', server: 's', tool: 'next' },
      ],
      continueExecute,
      new PayloadStore()
    );

    expect(continued.stoppedAt).toBeUndefined();
    expect(continueExecute).toHaveBeenCalledTimes(2);
  });

  it('reports invalid or forward references without executing that step', async () => {
    const execute = jest.fn(async () => ({ output: 'ok' }));

    const result = await runCallScript(
      [
        {
          id: 'first',
          server: 's',
          tool: 't',
          arguments: { value: { $ref: 'later#/value' } },
        },
        { id: 'later', server: 's', tool: 't' },
      ],
      execute,
      new PayloadStore()
    );

    expect(result.stoppedAt).toBe('first');
    expect(result.steps[0].isError).toBe(true);
    expect(result.steps[0].output).toContain('Unknown prior step');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate IDs and scripts longer than the maximum', async () => {
    const execute = jest.fn(async () => ({ output: 'ok' }));

    await expect(runCallScript(
      [
        { id: 'same', server: 's', tool: 'one' },
        { id: 'same', server: 's', tool: 'two' },
      ],
      execute,
      new PayloadStore()
    )).rejects.toThrow('Duplicate script step id');

    await expect(runCallScript(
      Array.from({ length: 21 }, (_, index) => ({
        id: `step-${index}`,
        server: 's',
        tool: 't',
      })),
      execute,
      new PayloadStore()
    )).rejects.toThrow('at most 20 steps');
  });

  it.each([
    ['a step that is null', null, 'requires a non-empty id'],
    ['a numeric id', { id: 1, server: 's', tool: 't' }, 'requires a non-empty id'],
    ['a blank server', { id: 'bad', server: ' ', tool: 't' }, 'requires non-empty server and tool names'],
    ['a missing tool', { id: 'bad', server: 's' }, 'requires non-empty server and tool names'],
    ['array arguments', { id: 'bad', server: 's', tool: 't', arguments: [] }, 'must be an object'],
    ['string arguments', { id: 'bad', server: 's', tool: 't', arguments: '{}' }, 'must be an object'],
  ])('refuses %s before any backend call', async (_label, step, message) => {
    const execute = jest.fn(async () => ({ output: 'ok' }));

    await expect(runCallScript(
      [{ id: 'valid', server: 's', tool: 't' }, step] as unknown as Parameters<typeof runCallScript>[0],
      execute,
      new PayloadStore()
    )).rejects.toThrow(message);

    expect(execute).not.toHaveBeenCalled();
  });

  it('points references into structured data, and gives a whole step as its text', async () => {
    const execute = jest.fn(async (_s: string, tool: string, _args: Record<string, unknown>) =>
      tool === 'find'
        ? {
            output: 'Found 1\n{"items":[{"id":7}]}',
            text: 'Found 1',
            data: view({ items: [{ id: 7 }] }),
          }
        : { output: 'ok' }
    );
    await runCallScript(
      [
        { id: 'find', server: 's', tool: 'find' },
        {
          id: 'use',
          server: 's',
          tool: 'use',
          arguments: { id: { $ref: 'find#/items/0/id' }, text: { $ref: 'find' } },
        },
      ],
      execute,
      new PayloadStore()
    );
    expect(execute).toHaveBeenLastCalledWith('s', 'use', { id: 7, text: 'Found 1' });
  });

  it('points references into the declared form or the text, whichever has the field', async () => {
    const execute = jest.fn(async (_s: string, tool: string, _args: Record<string, unknown>) =>
      tool === 'one'
        ? {
            output: '{"id":7}',
            data: view({ result: [{ id: 7 }] }),
            alternative: view({ id: 7 }),
          }
        : { output: 'ok' }
    );
    await runCallScript(
      [
        { id: 'one', server: 's', tool: 'one' },
        {
          id: 'use',
          server: 's',
          tool: 'use',
          arguments: { declared: { $ref: 'one#/result/0/id' }, said: { $ref: 'one#/id' }, whole: { $ref: 'one' } },
        },
      ],
      execute,
      new PayloadStore()
    );
    expect(execute).toHaveBeenLastCalledWith('s', 'use', { declared: 7, said: 7, whole: { id: 7 } });
  });

  it.each<[string, string, unknown]>([
    ['a part only the text has', '{"user":{"id":1,"email":"e"}}', 'e'],
    ['nothing in text that is no data', 'Found 1', undefined],
  ])('looks past the first name of a reference: %s', async (_label, text, email) => {
    const value = { user: { id: 1 }, trace: 'r' };
    const execute = jest.fn(async (_s: string, tool: string, _args: Record<string, unknown>) =>
      tool === 'one' ? { output: text, text, data: view(value) } : { output: 'ok' }
    );
    const result = await runCallScript(
      [
        { id: 'one', server: 's', tool: 'one' },
        { id: 'use', server: 's', tool: 'use', arguments: { email: { $ref: 'one#/user/email' } } },
      ],
      execute,
      new PayloadStore()
    );
    if (email) expect(execute).toHaveBeenLastCalledWith('s', 'use', { email });
    else expect(JSON.stringify(result)).toContain('JSON Pointer property not found: \\"email\\"');
  });

  it('goes on after any kind of failed step only when the step says so', async () => {
    const execute = jest.fn(async (_s: string, tool: string, _args: Record<string, unknown>) => {
      if (tool === 'throws') throw new Error('refused');
      return { output: tool, isError: tool === 'fails' };
    });
    const failures = [
      { id: 'reference', server: 's', tool: 'echo', arguments: { $ref: 'none' } },
      { id: 'thrown', server: 's', tool: 'throws' },
      { id: 'returned', server: 's', tool: 'fails' },
    ];
    const last = {
      id: 'last',
      server: 's',
      tool: 'echo',
      arguments: { seen: { $ref: 'thrown' }, kept: { $ref: 'returned' } },
    };
    const run = await runCallScript(
      [...failures.map((step) => ({ ...step, continueOnError: true })), last],
      execute,
      new PayloadStore()
    );
    expect(run.stoppedAt).toBeUndefined();
    expect(run.steps.map(({ isError }) => isError)).toEqual([true, true, true, false]);
    expect(execute).toHaveBeenLastCalledWith('s', 'echo', { seen: 'refused', kept: 'fails' });

    for (const step of failures) {
      const stopped = await runCallScript([step, { ...last, arguments: {} }], execute, new PayloadStore());
      expect(stopped).toMatchObject({ stoppedAt: step.id, steps: [{ isError: true }] });
    }
  });

  it('stops when cancelled, whatever continueOnError says', async () => {
    const steps = ['a', 'b'].map((id) => ({ id, server: 's', tool: 't', continueOnError: true }));
    const controller = new AbortController();
    const execute = jest.fn(async () => {
      controller.abort();
      return { output: 'ok' };
    });
    const run = runCallScript(steps, execute, new PayloadStore(), undefined, undefined, {
      signal: controller.signal,
    });
    await expect(run).rejects.toBeInstanceOf(CallCancelledError);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('treats null arguments as none', async () => {
    const execute = jest.fn(async (_s: string, _t: string, _a: Record<string, unknown>) => ({ output: 'ok' }));
    const steps = [{ id: 'a', server: 's', tool: 't', arguments: null }];
    await runCallScript(steps as unknown as Parameters<typeof runCallScript>[0], execute, new PayloadStore());
    expect(execute).toHaveBeenCalledWith('s', 't', {});
  });

  it('caches large step output while retaining it for later references', async () => {
    const largeValue = 'x'.repeat(16_000);
    const execute = jest.fn(async (
      _server: string,
      tool: string,
      _args: Record<string, unknown>
    ) => {
      if (tool === 'large') {
        return { output: JSON.stringify({ value: largeValue }) };
      }
      return { output: 'done' };
    });
    const store = new PayloadStore();

    const result = await runCallScript(
      [
        { id: 'large', server: 's', tool: 'large' },
        {
          id: 'consume',
          server: 's',
          tool: 'consume',
          arguments: { value: { $ref: 'large#/value' } },
        },
      ],
      execute,
      store,
      10_000
    );

    const { payload, output } = result.steps[0];
    expect(payload).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), chars: store.read(payload!.id).totalChars });
    expect(output).toContain(`mcp-cli output read ${payload!.id} 2000`);
    expect(execute).toHaveBeenNthCalledWith(
      2,
      's',
      'consume',
      { value: largeValue }
    );

    store.destroy();
  });

  it('reports a shaped step while later references still see the full output', async () => {
    const store = new PayloadStore();
    const execute = jest.fn(async (_server: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'list') {
        return {
          output: JSON.stringify({
            items: [
              { id: 1, title: 'auth bug', secret: 'x' },
              { id: 2, title: 'docs', secret: 'y' },
            ],
          }),
        };
      }
      return { output: JSON.stringify({ received: args }) };
    });

    try {
      const result = await runCallScript(
        [
          { id: 'list', server: 's', tool: 'list', want: { items: [{ id: 'integer' }] }, where: 'auth' },
          { id: 'use', server: 's', tool: 'use', arguments: { secret: { $ref: 'list#/items/1/secret' } } },
        ],
        execute,
        store,
        10_000,
        async (output, spec) => {
          const { shapeAndStore } = await import('../../src/services/shaped-call.js');
          return shapeAndStore(output, spec, store, 10_000);
        }
      );

      expect(JSON.parse(result.steps[0].output)).toEqual({ items: [{ id: 1 }] });
      expect(result.steps[0].shaped?.meta.filter?.where).toBe('auth');
      expect(result.steps[0].shaped?.source?.id).toBeDefined();
      expect(execute).toHaveBeenLastCalledWith('s', 'use', { secret: 'y' });
    } finally {
      store.destroy();
    }
  });

  it('ignores want/where when no shaper is supplied', async () => {
    const store = new PayloadStore();
    try {
      const result = await runCallScript(
        [{ id: 'a', server: 's', tool: 't', want: { x: 'number' } }],
        async () => ({ output: '{"x":1,"y":2}' }),
        store
      );
      expect(result.steps[0].output).toBe('{"x":1,"y":2}');
      expect(result.steps[0].shaped).toBeUndefined();
    } finally {
      store.destroy();
    }
  });

  it('reports a shaped step with no data as empty output', async () => {
    const store = new PayloadStore();
    try {
      const result = await runCallScript(
        [{ id: 'a', server: 's', tool: 't', where: 'x' }],
        async () => ({ output: 'big' }),
        store,
        10_000,
        async () => ({
          meta: { notes: [] } as never,
          shapedPayload: { id: 'p', chars: 3, shown: 0, start: '', next: 'read p' },
        })
      );
      expect(result.steps[0].output).toBe('');
      expect(result.steps[0].shaped?.shapedPayload?.id).toBe('p');
    } finally {
      store.destroy();
    }
  });
});
