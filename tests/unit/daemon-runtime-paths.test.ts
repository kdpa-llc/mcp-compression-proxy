import { describe, expect, it } from '@jest/globals';
import { join, resolve } from 'path';
import {
  applyRuntimeFlags,
  getDaemonRuntimePaths,
  parseRuntimeFlags,
} from '../../src/cli/runtime-paths.js';

describe('getDaemonRuntimePaths', () => {
  it('preserves the legacy single-daemon paths by default', () => {
    const paths = getDaemonRuntimePaths({}, '/home/test');

    expect(paths).toEqual({
      baseDir: '/home/test/.mcp-compression-proxy',
      socketPath: '/home/test/.mcp-compression-proxy/daemon.sock',
      pidFile: '/home/test/.mcp-compression-proxy/daemon.pid',
      readyFile: '/home/test/.mcp-compression-proxy/daemon.ready',
      logFile: '/home/test/.mcp-compression-proxy/daemon.log',
      payloadDir: '/home/test/.mcp-compression-proxy/payloads',
      releaseId: 'legacy',
    });
  });

  it('uses versioned runtime overrides without changing shared payload storage', () => {
    const baseDir = '/home/test/.mcp-compression-proxy';
    const runtimeDir = join(baseDir, 'releases', 'release-a', 'runtime');
    const paths = getDaemonRuntimePaths({
      MCP_DAEMON_BASE_DIR: baseDir,
      MCP_DAEMON_SOCKET_PATH: join(runtimeDir, 'daemon.sock'),
      MCP_DAEMON_PID_FILE: join(runtimeDir, 'daemon.pid'),
      MCP_DAEMON_READY_FILE: join(runtimeDir, 'daemon.ready'),
      MCP_DAEMON_LOG_FILE: join(runtimeDir, 'daemon.log'),
      MCP_DAEMON_RELEASE_ID: 'release-a',
    }, '/ignored');

    expect(paths).toEqual({
      baseDir,
      socketPath: join(runtimeDir, 'daemon.sock'),
      pidFile: join(runtimeDir, 'daemon.pid'),
      readyFile: join(runtimeDir, 'daemon.ready'),
      logFile: join(runtimeDir, 'daemon.log'),
      payloadDir: join(baseDir, 'payloads'),
      releaseId: 'release-a',
    });
  });

  it('allows an explicit shared payload directory override', () => {
    const paths = getDaemonRuntimePaths({
      MCP_PAYLOAD_DIR: '/secure/shared/payloads',
    }, '/home/test');

    expect(paths.payloadDir).toBe('/secure/shared/payloads');
  });
});

describe('parseRuntimeFlags and applyRuntimeFlags', () => {
  it('parses separate and equals forms of --config and --daemon-dir', () => {
    const separated = parseRuntimeFlags(
      ['--config', 'profiles/dev/servers.json', '--daemon-dir', 'state/dev', 'doctor'],
      '/workspace'
    );
    expect(separated).toEqual({
      configPath: resolve('/workspace', 'profiles/dev/servers.json'),
      daemonDir: resolve('/workspace', 'state/dev'),
      rest: ['doctor'],
    });

    const equalsForm = parseRuntimeFlags([
      '--config=/etc/mcp/servers.json',
      '--daemon-dir=/var/lib/mcp-state',
      'tools',
    ]);
    expect(equalsForm).toEqual({
      configPath: resolve('/etc/mcp/servers.json'),
      daemonDir: resolve('/var/lib/mcp-state'),
      rest: ['tools'],
    });
  });

  it('rejects missing or empty values for --config and --daemon-dir', () => {
    expect(() => parseRuntimeFlags(['--config'])).toThrow('Missing value for --config');
    expect(() => parseRuntimeFlags(['--config=   '])).toThrow('Missing value for --config');
    expect(() => parseRuntimeFlags(['--daemon-dir'])).toThrow('Missing value for --daemon-dir');
    expect(() => parseRuntimeFlags(['--daemon-dir='])).toThrow('Missing value for --daemon-dir');
  });

  it('applies parsed runtime flags into env and leaves omitted flags untouched', () => {
    const env: NodeJS.ProcessEnv = {
      MCP_DAEMON_SOCKET_PATH: '/stale/daemon.sock',
      MCP_DAEMON_PID_FILE: '/stale/daemon.pid',
      MCP_DAEMON_READY_FILE: '/stale/daemon.ready',
      MCP_DAEMON_LOG_FILE: '/stale/daemon.log',
      MCP_PAYLOAD_DIR: '/stale/payloads',
    };
    const rest = applyRuntimeFlags(
      ['--config', 'custom.json', '--daemon-dir', 'custom-state', 'status'],
      env,
      '/workspace'
    );
    expect(rest).toEqual(['status']);
    expect(env.MCP_PROXY_CONFIG).toBe(resolve('/workspace', 'custom.json'));
    expect(env.MCP_DAEMON_BASE_DIR).toBe(resolve('/workspace', 'custom-state'));
    expect(env.MCP_DAEMON_SOCKET_PATH).toBeUndefined();
    expect(env.MCP_DAEMON_PID_FILE).toBeUndefined();
    expect(env.MCP_DAEMON_READY_FILE).toBeUndefined();
    expect(env.MCP_DAEMON_LOG_FILE).toBeUndefined();
    expect(env.MCP_PAYLOAD_DIR).toBeUndefined();

    const untouchedEnv: NodeJS.ProcessEnv = {};
    expect(applyRuntimeFlags(['tools'], untouchedEnv, '/workspace')).toEqual(['tools']);
    expect(untouchedEnv.MCP_PROXY_CONFIG).toBeUndefined();
    expect(untouchedEnv.MCP_DAEMON_BASE_DIR).toBeUndefined();

    // Default arguments path
    const originalConfig = process.env.MCP_PROXY_CONFIG;
    const originalDir = process.env.MCP_DAEMON_BASE_DIR;
    try {
      expect(applyRuntimeFlags(['help'])).toEqual(['help']);
    } finally {
      if (originalConfig === undefined) delete process.env.MCP_PROXY_CONFIG;
      else process.env.MCP_PROXY_CONFIG = originalConfig;
      if (originalDir === undefined) delete process.env.MCP_DAEMON_BASE_DIR;
      else process.env.MCP_DAEMON_BASE_DIR = originalDir;
    }
  });
});
