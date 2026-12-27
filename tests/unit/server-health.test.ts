import { describe, it, expect } from '@jest/globals';
import { unavailableServers } from '../../src/mcp/server-health.js';

describe('unavailableServers', () => {
  it('names servers that failed, not ones that are up, starting or closed until next use', () => {
    expect(
      unavailableServers([
        { name: 'up', connected: true, state: 'ready' },
        { name: 'starting', connected: false, state: 'starting' },
        { name: 'idle', connected: false, state: 'closed' },
        { name: 'down', connected: false, state: 'failed', lastError: 'refused' },
        { name: 'mute', connected: false, state: 'failed' },
      ])
    ).toEqual([
      { server: 'down', error: 'refused' },
      { server: 'mute', error: 'not connected' },
    ]);
  });
});
