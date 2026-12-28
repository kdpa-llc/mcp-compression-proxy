import { describe, it, expect, jest } from '@jest/globals';
import { CallSuggester } from '../../src/services/call-suggester.js';
import { ToolSearch } from '../../src/search/tool-search.js';
import type { CatalogTool } from '../../src/mcp/tool-catalog.js';
import type { ModelBackend, ModelSelection } from '../../src/models/types.js';

const tools: CatalogTool[] = [
  {
    serverName: 'fs',
    toolName: 'list_directory',
    description: 'List files and folders in a directory.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    annotations: { readOnlyHint: true },
  },
  {
    serverName: 'fs',
    toolName: 'delete_file',
    description: 'Delete a file from disk.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
];

const catalog = {
  list: async () => tools,
  find: async (server: string, tool: string) =>
    tools.find((entry) => entry.serverName === server && entry.toolName === tool),
};

function suggester(selection?: Partial<ModelSelection> | Error) {
  const search = new ToolSearch(catalog, { getCompressedDescription: () => undefined });
  const selectTool = jest.fn<ModelBackend['selectTool']>(async () => {
    if (selection instanceof Error) throw selection;
    return { calls: [], suppressed: [], confidence: 0.95, ungrounded: [], ...selection };
  });
  return {
    instance: new CallSuggester(search, catalog, selection === undefined ? undefined : { selectTool }),
    selectTool,
  };
}

describe('CallSuggester', () => {
  it('returns candidates with schemas when no model is configured', async () => {
    const { instance } = suggester();
    const result = await instance.suggest('list the files in a folder');

    expect(result.candidates[0]).toMatchObject({
      server: 'fs',
      tool: 'list_directory',
      inputSchema: { required: ['path'] },
      annotations: { readOnlyHint: true },
    });
    expect(result.proposal).toBeUndefined();
    expect(result.runnable).toBe(false);
    expect(result.runBlockedBy).toBe('no local model');
  });

  it('goes on without a tool whose server does not answer, and says so', async () => {
    const { list, find } = catalog;
    const patchy = {
      list,
      find: async (server: string, tool: string) => {
        if (tool === 'delete_file') throw new Error("Server 'fs' is unavailable: refused");
        return find(server, tool);
      },
    };
    const search = new ToolSearch(patchy, { getCompressedDescription: () => undefined });
    const result = await new CallSuggester(search, patchy).suggest('delete or list a file on disk or folder');
    expect(result.candidates.map(({ tool }) => tool)).toEqual(['list_directory']);
    expect(result.notes).toContain("Server 'fs' is unavailable: refused");
  });

  it('reports when nothing matches', async () => {
    const { instance } = suggester({});
    const result = await instance.suggest('zzzz qqqq');
    expect(result.candidates).toEqual([]);
    expect(result.runBlockedBy).toBe('no candidate tools');
  });

  it('proposes a runnable call for a confident, grounded, read-only choice', async () => {
    const { instance, selectTool } = suggester({
      calls: [{ name: 'fs__list_directory', arguments: { path: '/tmp' } }],
      reasoning: "'/tmp' -> path",
    });
    const result = await instance.suggest('list the files in /tmp folder');

    expect(selectTool).toHaveBeenCalledWith(
      'list the files in /tmp folder',
      expect.arrayContaining([
        expect.objectContaining({ name: 'fs__list_directory', parameters: tools[0].inputSchema }),
      ])
    );
    expect(result.proposal).toMatchObject({
      server: 'fs',
      tool: 'list_directory',
      arguments: { path: '/tmp' },
      readOnly: true,
      withheld: false,
    });
    expect(result.runnable).toBe(true);
  });

  it.each([
    [
      'a tool without readOnlyHint',
      { calls: [{ name: 'fs__delete_file', arguments: { path: '/tmp/x' } }] },
      'readOnlyHint',
    ],
    [
      'low confidence',
      { calls: [{ name: 'fs__list_directory', arguments: { path: '/' } }], confidence: 0.4 },
      'below 0.9',
    ],
    [
      'unknown confidence',
      { calls: [{ name: 'fs__list_directory', arguments: { path: '/' } }], confidence: null },
      'unknown',
    ],
    [
      'ungrounded arguments',
      {
        calls: [{ name: 'fs__list_directory', arguments: { path: '/etc' } }],
        ungrounded: ['fs__list_directory.path'],
      },
      'not found in the request: path',
    ],
    [
      'a withheld call',
      { suppressed: [{ name: 'fs__list_directory', arguments: { path: '/' } }] },
      'withheld',
    ],
    [
      'several calls',
      {
        calls: [
          { name: 'fs__list_directory', arguments: { path: '/a' } },
          { name: 'fs__delete_file', arguments: { path: '/b' } },
        ],
      },
      'more than one call',
    ],
    [
      'a call next to one that no candidate offers',
      {
        calls: [
          { name: 'fs__list_directory', arguments: { path: '/a' } },
          { name: 'shell__wipe', arguments: { path: '/' } },
        ],
      },
      'more than one call',
    ],
    [
      'an ungrounded argument the model reports without its call',
      {
        calls: [{ name: 'fs__list_directory', arguments: { path: '/etc' } }],
        ungrounded: ['path'],
      },
      'not found in the request: path',
    ],
  ])('never marks %s as runnable', async (_label, selection, reason) => {
    const { instance } = suggester(selection as Partial<ModelSelection>);
    const result = await instance.suggest('list or delete files in a folder');

    expect(result.proposal).toBeDefined();
    expect(result.runnable).toBe(false);
    expect(result.runBlockedBy).toContain(reason);
  });

  it('tells the calls apart when it reports ungrounded arguments', async () => {
    const { instance } = suggester({
      calls: [
        { name: 'fs__list_directory', arguments: { path: '/a' } },
        { name: 'fs__delete_file', arguments: { path: '/b' } },
      ],
      ungrounded: ['fs__delete_file.path'],
    });
    const result = await instance.suggest('list or delete files in a folder');
    expect(result.proposal?.ungrounded).toEqual([]);
    expect(result.followUps.map(({ ungrounded }) => ungrounded)).toEqual([['path']]);
  });

  it('explains when the model proposes nothing or fails', async () => {
    const empty = await suggester({ calls: [] }).instance.suggest('list files');
    expect(empty.runBlockedBy).toBe('no proposal');

    const unknown = await suggester({
      calls: [{ name: 'other__tool', arguments: {} }],
    }).instance.suggest('list files');
    expect(unknown.proposal).toBeUndefined();
    expect(unknown.notes).toContain('The model proposed a call to an unknown tool: other__tool.');

    const failed = await suggester(new Error('bridge down')).instance.suggest('list files');
    expect(failed.runBlockedBy).toBe('model error');
    expect(failed.notes.join(' ')).toContain('bridge down');
  });
});

describe('CallSuggester edges', () => {
  it('drops a search hit the catalog no longer has, and reports a non-Error failure', async () => {
    const search = new ToolSearch(catalog, { getCompressedDescription: () => undefined });
    const gone = { find: async (server: string, tool: string) => (tool === 'delete_file' ? undefined : catalog.find(server, tool)) };
    const selectTool = jest.fn<ModelBackend['selectTool']>(async () => Promise.reject('bridge gone'));

    const result = await new CallSuggester(search, gone, { selectTool }).suggest('delete or list files');

    expect(result.candidates.map((candidate) => candidate.tool)).not.toContain('delete_file');
    expect(result.notes.join(' ')).toContain('bridge gone');
  });

  it('reports an ungrounded path that names the whole call', async () => {
    const { instance } = suggester({
      calls: [{ name: 'fs__list_directory', arguments: {} }],
      ungrounded: ['fs__list_directory'],
    });
    const result = await instance.suggest('list the files in a folder');
    expect(result.proposal?.ungrounded).toEqual(['fs__list_directory']);
  });

  it('describes an undescribed tool by name, and treats a call without arguments as empty', async () => {
    const bare: CatalogTool = { serverName: 'fs', toolName: 'stat', inputSchema: { type: 'object' } };
    const bareCatalog = { list: async () => [bare], find: async () => bare };
    const search = new ToolSearch(bareCatalog, { getCompressedDescription: () => undefined });
    const selectTool = jest.fn<ModelBackend['selectTool']>(async () => ({
      calls: [{ name: 'fs__stat' } as never],
      suppressed: [],
      confidence: 0.95,
      ungrounded: [],
    }));

    const result = await new CallSuggester(search, bareCatalog, { selectTool }).suggest('stat');

    expect(result.candidates[0].description).toBe('');
    expect(selectTool.mock.calls[0][1][0].description).toBe('stat');
    expect(result.proposal?.arguments).toEqual({});
  });
});
