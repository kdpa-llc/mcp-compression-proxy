import { describe, it, expect, jest } from '@jest/globals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  inlineText,
  isInlineText,
  structuredData,
  textResult,
  type MediaStore,
} from '../../src/services/result-content.js';

type Content = CallToolResult['content'];

const file = (uri: string, text: string): Content[number] => ({
  type: 'resource',
  resource: { uri, text },
});

describe('result content', () => {
  function render(content: Content, extra: Partial<CallToolResult> = {}) {
    const store = {
      saveMedia: jest.fn<MediaStore['saveMedia']>(() => ({ path: '/saved/file', bytes: 3 })),
    };
    return { store, ...textResult({ content, ...extra }, store) };
  }

  it('keeps the text of an embedded file, named only when there are several', () => {
    expect(render([{ type: 'text', text: 'done' }, file('repo://a', 'body')]).output).toBe('done\nbody');
    expect(render([file('repo://a', 'one'), file('repo://b', 'two')]).output).toBe(
      '--- repo://a ---\none\n--- repo://b ---\ntwo'
    );
  });

  it('saves binary parts and says where they are', () => {
    const { output, store } = render([
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'audio', data: 'BBBB', mimeType: 'audio/wav' },
      { type: 'resource', resource: { uri: 'repo://c.bin', blob: 'CCCC' } },
    ]);
    expect(output.split('\n')).toEqual([
      '[image: image/png, 3 bytes, saved to /saved/file]',
      '[audio: audio/wav, 3 bytes, saved to /saved/file]',
      '[repo://c.bin: application/octet-stream, 3 bytes, saved to /saved/file]',
    ]);
    expect(store.saveMedia.mock.calls).toEqual([
      ['AAAA', 'image/png'],
      ['BBBB', 'audio/wav'],
      ['CCCC', undefined],
    ]);
  });

  it.each([
    [new Error('disk full'), 'disk full'],
    ['odd', 'odd'],
  ])('keeps the rest of a result whose image cannot be saved', (thrown, reason) => {
    const store: MediaStore = {
      saveMedia: () => {
        throw thrown;
      },
    };
    const content: Content = [
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: 'still here' },
    ];
    expect(textResult({ content }, store).output).toBe(
      `[image: image/png, could not be saved: ${reason}]\nstill here`
    );
  });

  it('lists links, skips empty text and ignores kinds it does not know', () => {
    const { output } = render([
      { type: 'resource_link', uri: 'https://x/a', name: 'a', mimeType: 'text/plain' },
      { type: 'resource_link', uri: 'https://x/b', name: 'b' },
      { type: 'text', text: '' },
      { type: 'hologram' } as unknown as Content[number],
      { type: 'resource', resource: { uri: 'repo://empty' } } as unknown as Content[number],
    ]);
    expect(output).toBe('[link: a https://x/a (text/plain)]\n[link: b https://x/b]\n[repo://empty]');
  });

  it('writes out a result that is only structured content', () => {
    const { output, data } = render([], { structuredContent: { answer: 42 } });
    expect(output).toBe('{"answer":42}');
    expect(data).toBeUndefined();
    expect(render([]).output).toBe('');
  });

  it('counts text and embedded files as inline, and nothing else', () => {
    const image: Content[number] = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
    const blob: Content[number] = { type: 'resource', resource: { uri: 'repo://b', blob: 'AAAA' } };
    const content: Content = [{ type: 'text', text: 'a' }, file('repo://a', 'b'), image, blob];
    expect(inlineText({ content })).toBe('a\nb');
    expect(content.map(isInlineText)).toEqual([true, true, false, false]);
  });

  describe('data beside something else', () => {
    const says = (...texts: string[]): Content => texts.map((text) => ({ type: 'text', text }));
    const image: Content[number] = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
    const saved = '[image: image/png, 3 bytes, saved to /saved/file]';

    it('is shown after the text and kept apart from it', () => {
      const structuredContent = { items: [1, 2] };
      expect(render(says('Found 2 items'), { structuredContent })).toMatchObject({
        output: 'Found 2 items\n{"items":[1,2]}',
        text: 'Found 2 items',
        data: { value: structuredContent, beside: 'Found 2 items' },
      });
      expect(render([image], { structuredContent })).toMatchObject({
        output: `${saved}\n{"items":[1,2]}`,
        data: { value: structuredContent, beside: saved },
      });
    });

    it.each([
      ['a number', '2', { count: 2, items: ['a', 'b'] }],
      ['one of several values', 'done', { status: 'done', id: 7 }],
    ])('is not hidden by a text that is only %s', (_label, text, structuredContent) => {
      expect(render(says(text), { structuredContent }).data?.value).toBe(structuredContent);
    });

    it.each<[string, string[], Record<string, unknown> | undefined]>([
      ['there is none', ['text'], undefined],
      ['it is empty', ['text'], {}],
      ['the text is the data as JSON', ['{ "a": 1 }'], { a: 1 }],
    ])('is left out when %s', (_label, texts, structuredContent) => {
      const { output, data, alternative } = render(says(...texts), { structuredContent });
      expect(output).toBe(texts.join('\n'));
      expect(data).toBeUndefined();
      expect(alternative).toBeUndefined();
    });

    it.each<[string, string, Record<string, unknown>]>([
      ['the text', 'text', { result: 'text' }],
      ['the text under another name', '# file\nbody', { content: '# file\nbody' }],
      ['a number', '42', { result: 42 }],
    ])('is not shown when it repeats %s, but its field can be asked for', (_label, text, structuredContent) => {
      expect(render(says(text), { structuredContent })).toMatchObject({
        output: text,
        data: undefined,
        alternative: { value: structuredContent, beside: '' },
      });
    });

    it('is better to work on, but not shown again, when each text is one item of a list', () => {
      const structuredContent = { result: ['a', { id: 2 }] };
      expect(render([...says('a', '{"id": 2}'), image], { structuredContent })).toMatchObject({
        output: `a\n{"id": 2}\n${saved}`,
        text: 'a\n{"id": 2}',
        data: { value: structuredContent, beside: saved },
      });
      expect(structuredData({ content: says('a', 'other'), structuredContent })).toEqual({
        value: structuredContent,
        relation: 'new',
      });
      // A list with nothing in it is not repeated by a text that is not there.
      expect(render([file('repo://n', 'notes')], { structuredContent: { result: [] } }).output).toBe(
        'notes\n{"result":[]}'
      );
    });

    it('is not taken for a JSON text that says something else', () => {
      const structuredContent = { rows: [{ id: 7 }], total: 1 };
      const json = JSON.stringify(structuredContent);
      expect(render([...says('{"status":"ok"}'), file('repo://n', 'notes')], { structuredContent })).toMatchObject({
        output: `{"status":"ok"}\nnotes\n${json}`,
        data: { value: structuredContent, json, beside: '{"status":"ok"}\nnotes' },
        alternative: { value: { status: 'ok' }, json: '{"status":"ok"}', beside: `notes\n${json}` },
      });
      const differs = (text: string, value: Record<string, unknown>) =>
        structuredData({ content: says(text), structuredContent: value })?.relation;
      expect(differs('{"a":[1,2,3]}', { a: [1, 2] })).toBe('new');
      expect(differs('{"a":[1]}', { a: { 0: 1 } })).toBe('new');
      expect(differs('{"a":1}', { a: { b: 1 } })).toBe('new');
      expect(differs('{"a":1}', { a: null })).toBe('new');
      expect(differs('null', { result: null })).toBe('held');
      // Saying more, or leaving a null out, is still saying it.
      expect(differs('{"a":1,"more":true}', { a: 1, b: null })).toBeUndefined();
    });

    it.each<[string, string, unknown]>([
      ['a whole list', '[{"id":7},{"id":8}]', [{ id: 7 }, { id: 8 }]],
      ['its only item', '{"id":7}', [{ id: 7 }]],
      ['an object', '{"id":7}', { id: 7 }],
    ])('is the declared form when the text is %s without its wrapper', (_label, text, result) => {
      const { output, data, alternative } = render(says(text), { structuredContent: { result } });
      expect(output).toBe(text);
      expect(data).toEqual({ value: { result }, json: JSON.stringify({ result }), beside: '' });
      expect(alternative).toEqual({ value: JSON.parse(text), json: text, beside: '' });
    });

    it('never replaces a text that says more', () => {
      const bodies = '[{"id":7,"body":"long"}]';
      expect(render(says(bodies), { structuredContent: { result: [{ id: 7 }] } })).toMatchObject({
        output: bodies,
        data: { json: bodies, beside: '' },
        alternative: { json: '{"result":[{"id":7}]}', beside: bodies },
      });
      const relation = (texts: string[], value: Record<string, unknown>) =>
        structuredData({ content: says(...texts), structuredContent: value })?.relation;
      expect(relation(['{"rows":[1]}'], { meta: {} })).toBe('held');
      // One part per item is no JSON as a whole, so both are shown.
      expect(relation(['{"id":1,"body":"a"}', '{"id":2}'], { items: [{ id: 1 }, { id: 2 }] })).toBe('new');
    });

    it('leaves a JSON text to point into when a file comes with it', () => {
      const answer = render([...says('{"id":7}'), file('repo://n', 'notes')], { structuredContent: { status: 'ok' } });
      expect(answer.text).toBe('{"id":7}');
      expect(answer.output).toContain('notes');
    });

    it('can be a file that is all the tool says, beside a link', () => {
      const link: Content[number] = { type: 'resource_link', uri: 'https://x/r', name: 'r' };
      expect(render([file('repo://d', '{"items":[1]}'), link])).toMatchObject({
        output: '{"items":[1]}\n[link: r https://x/r]',
        text: '{"items":[1]}',
        data: { value: { items: [1] }, beside: '[link: r https://x/r]' },
      });
    });

    it('never hides an embedded file', () => {
      const report = file('repo://report', 'EMBEDDED REPORT');
      const structuredContent = { result: ['a', 'b'] };
      expect(render([...says('a', 'b'), report], { structuredContent })).toMatchObject({
        output: 'a\nb\nEMBEDDED REPORT',
        data: { value: structuredContent, beside: 'EMBEDDED REPORT' },
      });
      expect(render([...says('{"id":7}'), report])).toMatchObject({
        text: '{"id":7}',
        data: { value: { id: 7 }, beside: 'EMBEDDED REPORT' },
      });
      // The file itself can be what the structured content repeats.
      expect(render([report], { structuredContent: { content: 'EMBEDDED REPORT' } }).data).toBeUndefined();
    });

    it('leaves what the tool said apart from descriptions of its other parts', () => {
      const link: Content[number] = { type: 'resource_link', uri: 'https://x/r', name: 'r' };
      expect(render([...says('abc123'), link])).toMatchObject({
        output: 'abc123\n[link: r https://x/r]',
        text: 'abc123',
      });
      expect(render([link]).text).toBe('[link: r https://x/r]');
    });

    it('can be a JSON text with an image', () => {
      expect(render([...says('{"id":7}'), image])).toMatchObject({
        output: `{"id":7}\n${saved}`,
        text: '{"id":7}',
        data: { value: { id: 7 }, beside: saved },
      });
      expect(render([...says('a photo'), image]).data).toBeUndefined();
    });
  });
});
