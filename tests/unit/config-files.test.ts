import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { configFiles, peekSetting } from '../../src/config/config-files.js';

describe('peekSetting', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'mcp-config-files-'));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  const user = () => join(cwd, 'user.json');
  const project = () => join(cwd, 'servers.json');
  const mode = () => peekSetting((config) => config.backendMode, { cwd, env: { MCP_PROXY_CONFIG: 'user.json' } });

  it("prefers the project's value, and takes the user's when the project has none", () => {
    expect(mode()).toBeUndefined();
    writeFileSync(user(), '{"mcpServers":[],"backendMode":"daemon"}');
    expect(mode()).toBe('daemon');
    writeFileSync(project(), '{"mcpServers":[]}');
    expect(mode()).toBe('daemon');
    writeFileSync(project(), '{"mcpServers":[],"backendMode":"local"}');
    expect(mode()).toBe('local');
  });

  it('passes over files that hold no configuration', () => {
    writeFileSync(user(), '{"mcpServers":[],"backendMode":"daemon"}');
    for (const broken of ['{"mcpServers":', 'null', '']) {
      writeFileSync(project(), broken);
      expect(mode()).toBe('daemon');
    }
  });

  it("reads this process's own configuration by default", () => {
    const before = process.env.MCP_PROXY_CONFIG;
    writeFileSync(user(), '{"mcpServers":[],"cli":{"autoStartDaemon":false}}');
    process.env.MCP_PROXY_CONFIG = user();
    try {
      expect(configFiles({})).toEqual({ user: user(), project: join(process.cwd(), 'servers.json') });
      expect(peekSetting((config) => config.cli?.autoStartDaemon)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.MCP_PROXY_CONFIG;
      else process.env.MCP_PROXY_CONFIG = before;
    }
  });
});
