import { describe, it, expect } from '@jest/globals';
import { splitToolPath, toolPaths } from '../../src/mcp/tool-path.js';

describe('splitToolPath', () => {
  it('splits at the first slash, or after the longest server name there is', () => {
    expect(splitToolPath('fs/read/all', ['fs', 'git'])).toEqual({ server: 'fs', tool: 'read/all' });
    expect(splitToolPath('nope/read', ['fs'])).toEqual({ server: 'nope', tool: 'read' });
    const servers = ['github.com', 'github.com/up/docs'];
    expect(splitToolPath('github.com/up/docs/find', servers)).toEqual({ server: 'github.com/up/docs', tool: 'find' });
    expect(splitToolPath('github.com/up/dog', servers)).toEqual({ server: 'github.com', tool: 'up/dog' });
  });

  it('has no tool without a slash', () => {
    expect(splitToolPath('fs', ['fs'])).toEqual({ server: 'fs', tool: '' });
    expect(splitToolPath('/x', [])).toEqual({ server: '', tool: 'x' });
  });
});

describe('toolPaths', () => {
  it('has every server that fits, the longest name first', () => {
    expect(toolPaths('a__b__c', ['a', 'b', 'a__b'], '__')).toEqual([
      { server: 'a__b', tool: 'c' },
      { server: 'a', tool: 'b__c' },
    ]);
    expect(toolPaths('x__y__z', ['a'], '__')).toEqual([{ server: 'x', tool: 'y__z' }]);
    expect(toolPaths('plain', ['a'], '__')).toEqual([{ server: 'plain', tool: '' }]);
  });
});
