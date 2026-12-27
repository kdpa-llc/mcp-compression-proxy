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
      ['it repeats the text', ['text'], { result: 'text' }],
      ['it repeats the text under another name', ['# file\nbody'], { content: '# file\nbody' }],
      ['it repeats a number', ['42'], { result: 42 }],
    ])('is left out when %s', (_label, texts, structuredContent) => {
      const { output, data } = render(says(...texts), { structuredContent });
      expect(output).toBe(texts.join('\n'));
      expect(data).toBeUndefined();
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
        repeatsText: false,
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
