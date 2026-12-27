import { describe, it, expect, jest } from '@jest/globals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  inlineText,
  isInlineText,
  shapeSource,
  structuredBeyondText,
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
    const { output, structured } = render([], { structuredContent: { answer: 42 } });
    expect(JSON.parse(output)).toEqual({ answer: 42 });
    expect(structured).toEqual({ answer: 42 });
    expect(render([]).output).toBe('');
  });

  it('counts text and embedded files as inline, and nothing else', () => {
    const image: Content[number] = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
    const blob: Content[number] = { type: 'resource', resource: { uri: 'repo://b', blob: 'AAAA' } };
    const content: Content = [{ type: 'text', text: 'a' }, file('repo://a', 'b'), image, blob];
    expect(inlineText({ content })).toBe('a\nb');
    expect(content.map(isInlineText)).toEqual([true, true, false, false]);
  });

  describe('structured data beside the text', () => {
    it('is what shaping reads when the text is only a summary', () => {
      const structured = { items: [1, 2] };
      expect(structuredBeyondText({ output: 'Found 2 items', structured })).toBe(structured);
      expect(shapeSource({ output: 'Found 2 items', structured })).toBe('{"items":[1,2]}');
    });

    it.each([
      ['there is none', { output: 'text' }],
      ['the text is already JSON', { output: '{"a":1}', structured: { a: 1, b: 2 } }],
      ['it only wraps the text', { output: 'text', structured: { result: 'text' } }],
      ['it is null', { output: 'text', structured: null }],
    ])('is left alone when %s', (_label, result) => {
      expect(structuredBeyondText(result)).toBeUndefined();
      expect(shapeSource(result)).toBe(result.output);
    });

    it('is used when "result" holds data rather than text', () => {
      expect(shapeSource({ output: 'a\nb', structured: { result: ['a', 'b'] } })).toBe('{"result":["a","b"]}');
    });
  });
});
