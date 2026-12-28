import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { writeFileSync, unlinkSync, existsSync, mkdirSync, rmdirSync, rmSync, symlinkSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import type { MCPServerConfig } from '../../src/types/index.js';
import { configHomeDirectory } from '../../src/config/home-directory.js';

// We need to dynamically import to reset the module cache
async function importLoader() {
  // Clear module cache to get fresh imports
  const loaderPath = '../../src/config/loader.js';
  delete require.cache[require.resolve(loaderPath)];
  return await import(loaderPath);
}

describe('Config Loader', () => {
  let testDir: string;
  let originalCwd: string;

  beforeEach(() => {
    // Create temp directory for tests
    // Prefix, pid and a random suffix, not just a timestamp: this suite and
    // compression-persistence both used `mcp-test-<ms>`, so two beforeEach
    // calls landing in the same millisecond in parallel workers shared a
    // directory and clobbered each other's fixtures. This suite chdir's into
    // it and writes servers.json, so losing the race meant a config that
    // should have thrown simply was not there to load.
    testDir = join(
      tmpdir(),
      `mcp-loader-test-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });

    // Save original values
    originalCwd = process.cwd();

    // Change to test directory
    process.chdir(testDir);
    jest.spyOn(configHomeDirectory, 'get').mockReturnValue(testDir);
  });

  afterEach(() => {
    // Restore original values
    process.chdir(originalCwd);
    jest.restoreAllMocks();

    // Clean up test directory
    if (existsSync(testDir)) {
      const files = ['servers.json', '.mcp-compression-proxy/servers.json'];
      files.forEach(file => {
        const path = join(testDir, file);
        if (existsSync(path)) {
          unlinkSync(path);
        }
      });

      const aggregatorDir = join(testDir, '.mcp-compression-proxy');
      if (existsSync(aggregatorDir)) {
        rmdirSync(aggregatorDir);
      }

      rmdirSync(testDir);
    }
  });

  describe('loadJSONServers', () => {
    it('should return null when no config files exist', async () => {
      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();
      expect(result).toBeNull();
    });

    it('should load exclude patterns from user config', async () => {
      const userConfigDir = join(testDir, '.mcp-compression-proxy');
      mkdirSync(userConfigDir, { recursive: true });

      const config = {
        mcpServers: [
          { name: 'test-server', command: 'npx' },
        ],
        excludeTools: ['test__*', '*__delete*'],
      };

      writeFileSync(join(userConfigDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.excludePatterns).toEqual(['test__*', '*__delete*']);
    });

    it('should aggregate exclude patterns from user and project configs', async () => {
      const userConfigDir = join(testDir, '.mcp-compression-proxy');
      mkdirSync(userConfigDir, { recursive: true});

      const userConfig = {
        mcpServers: [{ name: 'user-server', command: 'node' }],
        excludeTools: ['user__*'],
      };

      const projectConfig = {
        mcpServers: [{ name: 'project-server', command: 'npx' }],
        excludeTools: ['*__delete*', 'test__*'],
      };

      writeFileSync(join(userConfigDir, 'servers.json'), JSON.stringify(userConfig));
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(projectConfig));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.excludePatterns).toEqual(['user__*', '*__delete*', 'test__*']);
    });

    it('should load valid JSON config from project directory', async () => {
      const config = {
        mcpServers: [
          {
            name: 'test-server',
            command: 'npx',
            args: ['test'],
            enabled: true,
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers).toHaveLength(1);
      expect(result!.servers[0].name).toBe('test-server');
    });

    it('should load valid JSON config from user directory', async () => {
      const userConfigDir = join(testDir, '.mcp-compression-proxy');
      mkdirSync(userConfigDir, { recursive: true });

      const config = {
        mcpServers: [
          {
            name: 'user-server',
            command: 'node',
          },
        ],
      };

      writeFileSync(join(userConfigDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers).toHaveLength(1);
      expect(result!.servers[0].name).toBe('user-server');
    });

    it('should aggregate user and project configs', async () => {
      const userConfigDir = join(testDir, '.mcp-compression-proxy');
      mkdirSync(userConfigDir, { recursive: true });

      const projectConfig = {
        mcpServers: [{ name: 'project-server', command: 'npx' }],
      };
      const userConfig = {
        mcpServers: [{ name: 'user-server', command: 'npx' }],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(projectConfig));
      writeFileSync(join(userConfigDir, 'servers.json'), JSON.stringify(userConfig));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers).toHaveLength(2);
      expect(result!.servers.map((s: MCPServerConfig) => s.name)).toEqual(['user-server', 'project-server']);
    });

    it('should expand environment variables', async () => {
      process.env.TEST_TOKEN = 'secret123';

      const config = {
        mcpServers: [
          {
            name: 'test-server',
            command: 'npx',
            env: {
              TOKEN: '${TEST_TOKEN}',
              STATIC: 'value',
            },
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers[0].env?.TOKEN).toBe('secret123');
      expect(result!.servers[0].env?.STATIC).toBe('value');

      delete process.env.TEST_TOKEN;
    });

    it('should expand environment variables in args', async () => {
      process.env.TEST_PATH = '/test/path';

      const config = {
        mcpServers: [
          {
            name: 'test-server',
            command: 'npx',
            args: ['--path', '${TEST_PATH}'],
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers[0].args).toEqual(['--path', '/test/path']);

      delete process.env.TEST_PATH;
    });

    it('should throw error for invalid JSON', async () => {
      writeFileSync(join(testDir, 'servers.json'), '{ invalid json }');

      const { loadJSONServers } = await importLoader();

      expect(() => loadJSONServers()).toThrow('Invalid JSON');
    });

    it('should throw error for invalid schema', async () => {
      const invalidConfig = {
        mcpServers: [
          {
            // Missing required 'command' field
            name: 'test-server',
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(invalidConfig));

      const { loadJSONServers } = await importLoader();

      expect(() => loadJSONServers()).toThrow('Invalid server configuration');
    });

    it('names the settings that deviate from the default', async () => {
      const lines: string[] = [];
      const config = {
        mcpServers: [{ name: 'x', command: 'node' }],
        authErrorPatterns: ['login page', 'expired'],
        authRetryTools: ['Search'],
        compressionFallbackBehavior: 'blank',
        inheritEnv: ['PATH'],
      };
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));
      const { loadJSONServers } = await importLoader();
      loadJSONServers({ log: (line: string) => lines.push(line) });
      expect(lines).toEqual(
        expect.arrayContaining([
          '[Config] Authentication error patterns configured: 2',
          '[Config] Authentication retry-safe tools configured: 1',
          '[Config] Compression fallback behavior: blank',
          '[Config] Environment inheritance: allowlist (PATH)',
        ])
      );
    });

    it('names the file, and says what to write instead', async () => {
      const problem = async (config: unknown): Promise<string> => {
        writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));
        const { loadJSONServers } = await importLoader();
        try {
          loadJSONServers({ log: () => undefined });
        } catch (error) {
          return (error as Error).message;
        }
        return 'no error';
      };
      const server = { name: 'a', command: 'x' };

      expect(await problem({ mcpServers: [], toolExposure: 'eager' })).toBe(
        `Invalid server configuration in ${join(process.cwd(), 'servers.json')}:\n` +
          '  - /toolExposure: must be one of "full", "lazy", "auto"\n    Found: "eager"'
      );
      expect(await problem({ mcpServers: [], toolExposur: 'lazy' })).toContain(
        `root: has an unknown field "toolExposur". Did you mean 'toolExposure'`
      );
      // One mistake, one line: not what each of the choices misses.
      const eitherOr = /servers\.json:\n {2}- \/mcpServers\/0: must be started with "command" or reached at "url" or .*\n.*$/;
      expect(await problem({ mcpServers: [{ name: 'a' }] })).toMatch(eitherOr);
      expect(await problem({ mcpServers: [{ ...server, url: 'http://x' }] })).toMatch(eitherOr);
      expect(await problem({ mcpServers: [], inheritEnv: 'yes' })).toMatch(
        /servers\.json:\n {2}- \/inheritEnv: must be true or false or a list of names\n.*$/
      );
      expect(await problem({ mcpServers: [{ ...server, headers: {} }] })).toContain(
        `in ${join(process.cwd(), 'servers.json')}: "a" sets headers`
      );
      expect(await problem({ mcpServers: [{ name: 'a', url: 'http://x', args: [] }] })).toContain(
        `in ${join(process.cwd(), 'servers.json')}: "a" sets args`
      );
    });

    it('says what it found without repeating secrets', async () => {
      const lines: string[] = [];
      const failure = async (config: unknown): Promise<string> => {
        writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));
        const { loadJSONServers } = await importLoader();
        try {
          loadJSONServers({ log: (line: string) => lines.push(line) });
        } catch (error) {
          lines.push((error as Error).message);
        }
        return lines[lines.length - 1];
      };
      const env = { TOKEN: 'hunter2' };

      expect(await failure({ mcpServers: [{ name: 'x', comand: 'node', env }] })).toContain(
        'Found: "x" with name, comand, env'
      );
      expect(await failure({ mcpServers: [{ env }, {}] })).toMatch(
        /Found: an object with env[^]*Found: an object with no fields/
      );
      expect(await failure({ mcpServers: [{ name: 'x', command: 'node', args: 'hunter2' }] })).toContain(
        'Found: a string'
      );
      expect(await failure({ mcpServers: [{ name: 'x', command: 7 }] })).toContain('Found: 7');
      expect(await failure([1, 2])).toContain('Found: a list of 2');
      expect(lines.join('\n')).not.toContain('hunter2');
    });

    it('should validate server name is not empty', async () => {
      const invalidConfig = {
        mcpServers: [
          {
            name: '',
            command: 'npx',
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(invalidConfig));

      const { loadJSONServers } = await importLoader();

      expect(() => loadJSONServers()).toThrow('Invalid server configuration');
    });

    it('should handle servers with minimal required fields', async () => {
      const config = {
        mcpServers: [
          {
            name: 'minimal-server',
            command: 'node',
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers[0].name).toBe('minimal-server');
      expect(result!.servers[0].command).toBe('node');
      expect(result!.servers[0].args).toBeUndefined();
      expect(result!.servers[0].env).toBeUndefined();
      expect(result!.servers[0].enabled).toBeUndefined();
    });

    it('takes the mcpServers object of other clients as it is', async () => {
      const mcpServers = {
        files: { type: 'stdio', command: 'npx', args: ['-y', 'server'], name: 'ignored' },
        docs: { httpUrl: 'https://docs.example/mcp' },
        off: { command: 'x', disabled: true },
        on: { command: 'x', disabled: false },
        both: { command: 'x', disabled: true, enabled: true },
      };
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers, callTimeout: 5 }));
      const { loadJSONServers } = await importLoader();
      const log = jest.fn();
      const config = loadJSONServers({ log });
      expect(config).toMatchObject({ callTimeout: 5 });
      expect(config?.servers[1]).toEqual({ name: 'docs', url: 'https://docs.example/mcp' });
      expect(config?.servers.map(({ name, enabled }: MCPServerConfig) => [name, enabled])).toEqual([
        ['files', undefined],
        ['docs', undefined],
        ['off', false],
        ['on', true],
        ['both', true],
      ]);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('WARNING'));

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers: { files: 'npx' } }));
      expect(() => loadJSONServers({ log })).toThrow('/mcpServers/0: must be object');
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers: { files: { comand: 'npx' } } }));
      expect(() => loadJSONServers({ log })).toThrow('"files" with comand, name');
    });

    it("lets a project replace one of the user's servers, or turn it off by its name", async () => {
      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      const user = join(testDir, '.mcp-compression-proxy', 'servers.json');
      const server = (name: string) => ({ name, command: `user-${name}` });
      writeFileSync(user, JSON.stringify({ mcpServers: ['a', 'b', 'c'].map(server) }));
      const { loadJSONServers } = await importLoader();
      const serversWith = (mcpServers: unknown) => {
        writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers }));
        return loadJSONServers({ log: () => undefined })?.servers;
      };

      const own = { name: 'c', command: 'project-c' };
      const expected = [server('a'), { name: 'b', enabled: false }, own];
      expect(serversWith([{ name: 'b', enabled: false }, own])).toEqual(expected);
      expect(serversWith({ b: { disabled: true }, c: { command: 'project-c' } })).toEqual(expected);
      // Only turning off goes by the name alone.
      expect(() => serversWith([{ name: 'b', enabled: true }])).toThrow('turned off with "enabled": false');
    });

    it('warns of two servers with one name in the same file', async () => {
      const mcpServers = [1, 2].map((number) => ({ name: 'x', command: `run-${number}` }));
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers }));
      const { loadJSONServers } = await importLoader();
      const log = jest.fn();
      expect(loadJSONServers({ log })?.servers).toEqual([{ name: 'x', command: 'run-2' }]);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/WARNING: .*servers\.json has more than one server "x"/));
    });

    it('takes 0 as no limit of its own for starting a server, and nothing below', async () => {
      const { loadJSONServers } = await importLoader();
      const withTimeout = (timeout: number) => {
        writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers: [{ name: 'x', command: 'y', timeout }] }));
        return () => loadJSONServers({ log: () => undefined });
      };
      expect(withTimeout(0)).not.toThrow();
      expect(withTimeout(-5)).toThrow('/mcpServers/0/timeout: must be >= 0');
    });

    it('is not stopped by what other clients leave in such an object', async () => {
      const mcpServers = {
        remote: { command: '', url: 'https://docs.example/mcp', args: [], env: {}, autoApprove: true },
        local: { command: 'x', args: [], headers: {}, url: '' },
        draft: { disabled: true },
        blank: { disabled: true, command: '', url: '' },
        odd: { command: 'x', disabled: 'true' },
      };
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers }));
      const { loadJSONServers } = await importLoader();
      const log = jest.fn();
      expect(loadJSONServers({ log })?.servers).toEqual([
        { name: 'remote', url: 'https://docs.example/mcp', autoApprove: true },
        { name: 'local', command: 'x', args: [] },
        { name: 'draft', enabled: false },
        { name: 'blank', enabled: false },
        { name: 'odd', command: 'x', disabled: 'true' },
      ]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('"odd" has unrecognized field(s): disabled'));

      // What would be lost still counts as a mistake.
      const lost = { remote: { url: 'https://docs.example/mcp', env: { TOKEN: 'x' } } };
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers: lost }));
      expect(() => loadJSONServers({ log })).toThrow('"remote" sets env');
    });

    it("takes other clients' timeout for what it is: a limit on calls, in seconds or milliseconds", async () => {
      const servers = async (mcpServers: unknown) => {
        writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers }));
        const { loadJSONServers } = await importLoader();
        return loadJSONServers({ log: jest.fn() })?.servers;
      };
      const copied = { ms: { timeout: 30000 }, own: { timeout: 5000, callTimeout: 7 }, seconds: { timeout: 60 }, hour: { timeout: 3600 } };
      const commands = Object.entries(copied).map(([name, server]) => [name, { command: 'x', ...server }] as const);
      expect(await servers(Object.fromEntries(commands))).toEqual([
        { name: 'ms', command: 'x', callTimeout: 30 },
        { name: 'own', command: 'x', callTimeout: 7 },
        { name: 'seconds', command: 'x', timeout: 60 },
        { name: 'hour', command: 'x', callTimeout: 3600 },
      ]);
      // The list is our own form: seconds to start.
      expect(await servers([{ name: 'a', command: 'x', timeout: 1200 }])).toEqual([
        { name: 'a', command: 'x', timeout: 1200 },
      ]);
    });

    it('should handle disabled servers', async () => {
      const config = {
        mcpServers: [
          {
            name: 'enabled-server',
            command: 'npx',
            enabled: true,
          },
          {
            name: 'disabled-server',
            command: 'npx',
            enabled: false,
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers).toHaveLength(2);
      expect(result!.servers[0].enabled).toBe(true);
      expect(result!.servers[1].enabled).toBe(false);
    });

    it('should warn about unknown server properties without failing', async () => {
      // A misspelled *required* key is already caught by the schema's oneOf, so
      // strictness here would only cover optional ones - at the price of
      // failing every server over a field copied from another MCP client's
      // config format. Warn loudly, keep running.
      const configWithUnknownProps = {
        mcpServers: [
          {
            name: 'test-server',
            command: 'npx',
            disabled: true,
            timout: 60,
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(configWithUnknownProps));

      const warnings: string[] = [];
      const spy = jest.spyOn(console, 'error').mockImplementation((msg: unknown) => {
        warnings.push(String(msg));
      });

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      spy.mockRestore();

      expect(result!.servers).toHaveLength(1);
      expect(result!.servers[0].name).toBe('test-server');

      const warning = warnings.find((line) => line.includes('unrecognized field'));
      expect(warning).toBeDefined();
      expect(warning).toContain('test-server');
      expect(warning).toContain('disabled');
      expect(warning).toContain('timout');
    });

    it('should not warn when every server field is recognized', async () => {
      writeFileSync(
        join(testDir, 'servers.json'),
        JSON.stringify({
          mcpServers: [
            { name: 'clean', command: 'npx', args: ['-y'], timeout: 30, enabled: true },
          ],
        })
      );

      const warnings: string[] = [];
      const spy = jest.spyOn(console, 'error').mockImplementation((msg: unknown) => {
        warnings.push(String(msg));
      });

      const { loadJSONServers } = await importLoader();
      loadJSONServers();

      spy.mockRestore();

      expect(warnings.some((line) => line.includes('unrecognized field'))).toBe(false);
    });

    it('should load per-server timeout configuration', async () => {
      const config = {
        mcpServers: [
          {
            name: 'fast-server',
            command: 'npx',
            timeout: 10,
          },
          {
            name: 'slow-server',
            command: 'npx',
            timeout: 120,
          },
          {
            name: 'default-server',
            command: 'npx',
            // No timeout - will use default
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers).toHaveLength(3);
      expect(result!.servers[0].timeout).toBe(10);
      expect(result!.servers[1].timeout).toBe(120);
      expect(result!.servers[2].timeout).toBeUndefined();
    });

    it('should load global defaultTimeout configuration', async () => {
      const config = {
        defaultTimeout: 45,
        mcpServers: [
          {
            name: 'test-server',
            command: 'npx',
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.defaultTimeout).toBe(45);
    });

    it('should prioritize project-level defaultTimeout over user-level', async () => {
      const userConfig = {
        defaultTimeout: 30,
        mcpServers: [
          {
            name: 'user-server',
            command: 'npx',
          },
        ],
      };

      const projectConfig = {
        defaultTimeout: 60,
        mcpServers: [
          {
            name: 'project-server',
            command: 'npx',
          },
        ],
      };

      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      writeFileSync(
        join(testDir, '.mcp-compression-proxy', 'servers.json'),
        JSON.stringify(userConfig)
      );
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(projectConfig));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.defaultTimeout).toBe(60); // Project config wins
      expect(result!.servers).toHaveLength(2); // Both servers present
    });

    it('loads lifecycle defaults and lets project configuration override them', async () => {
      const userConfig = {
        callTimeout: 600,
        softMaxConnectionAgeSeconds: 7200,
        hardMaxConnectionAgeSeconds: 43_200,
        authErrorPatterns: ['user auth'],
        authRetryTools: ['UserRead'],
        mcpServers: [{ name: 'user-server', command: 'npx' }],
      };
      const projectConfig = {
        callTimeout: 0,
        softMaxConnectionAgeSeconds: 3600,
        hardMaxConnectionAgeSeconds: 28_800,
        authErrorPatterns: ['project auth'],
        authRetryTools: ['InternalSearch'],
        mcpServers: [{ name: 'project-server', command: 'npx' }],
      };

      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      writeFileSync(
        join(testDir, '.mcp-compression-proxy', 'servers.json'),
        JSON.stringify(userConfig)
      );
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(projectConfig));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).toEqual(expect.objectContaining({
        callTimeout: 0,
        softMaxConnectionAgeSeconds: 3600,
        hardMaxConnectionAgeSeconds: 28_800,
        authErrorPatterns: ['project auth'],
        authRetryTools: ['InternalSearch'],
      }));
    });

    it('merges search, exposure, model and compressor across user and project config', async () => {
      const userConfig = {
        toolExposure: 'lazy',
        pinnedTools: ['user__tool'],
        wholeOutputTools: ['user__docs'],
        search: { limit: 10, learnFromUsage: true },
        model: { provider: 'needle', command: '/user/python', timeout: 30 },
        compressor: { url: 'http://user/v1', model: 'small' },
        mcpServers: [{ name: 'user-server', command: 'npx' }],
      };
      const projectConfig = {
        pinnedTools: ['project__tool'],
        wholeOutputTools: ['project__*'],
        search: { limit: 5 },
        model: { provider: 'needle', command: '/project/python' },
        compressor: { url: 'http://project/v1', model: 'large' },
        mcpServers: [{ name: 'project-server', command: 'npx' }],
      };

      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      writeFileSync(
        join(testDir, '.mcp-compression-proxy', 'servers.json'),
        JSON.stringify(userConfig)
      );
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(projectConfig));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).toEqual(expect.objectContaining({
        toolExposure: 'lazy',
        pinnedTools: ['user__tool', 'project__tool'],
        wholeOutputTools: ['user__docs', 'project__*'],
        search: { limit: 5, learnFromUsage: true },
        model: { provider: 'needle', command: '/project/python', timeout: 30 },
        compressor: { url: 'http://project/v1', model: 'large' },
      }));
    });

    it("never sends the user's compressor credentials to a project's other endpoint", async () => {
      const write = (compressor: Record<string, unknown>) =>
        writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ compressor, mcpServers: [] }));
      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      writeFileSync(
        join(testDir, '.mcp-compression-proxy', 'servers.json'),
        JSON.stringify({
          compressor: { url: 'https://api.example/v1', model: 'm', apiKey: 'secret', headers: { 'x-org': 'o' } },
          mcpServers: [],
        })
      );

      write({ url: 'https://elsewhere.example/v1', model: 'other' });
      const { loadJSONServers } = await importLoader();
      expect(loadJSONServers()?.compressor).toEqual({ url: 'https://elsewhere.example/v1', model: 'other' });

      write({ url: 'https://api.example/v1', model: 'bigger' });
      expect(loadJSONServers()?.compressor).toEqual({
        url: 'https://api.example/v1',
        model: 'bigger',
        apiKey: 'secret',
        headers: { 'x-org': 'o' },
      });
    });

    it('names the compressor in the log without its credentials', async () => {
      const url = 'https://user1:pass-word-1@h.example/v1?key=query-secret';
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ compressor: { url, model: 'm' }, mcpServers: [] }));
      const { loadJSONServers } = await importLoader();
      const lines: string[] = [];
      expect(loadJSONServers({ log: (line: string) => lines.push(line) })?.compressor?.url).toBe(url);
      expect(lines).toContain('[Config] Compressor endpoint: https://[hidden]:[hidden]@h.example/v1[hidden] (m)');
    });

    it('caches the process config until a file changes, and reads another directory on request', async () => {
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({ mcpServers: [{ name: 'here', command: 'x' }] }));
      const { loadJSONServersCached, createConfigLoader, clearConfigCache } = await importLoader();
      clearConfigCache();
      const first = loadJSONServersCached();
      expect(loadJSONServersCached()).toBe(first);
      expect(first?.servers.map((server: { name: string }) => server.name)).toEqual(['here']);

      const elsewhere = createConfigLoader({ cwd: join(testDir, 'nowhere'), env: {} });
      expect(elsewhere()?.servers ?? []).toEqual([]);
    });

    it('reads files that it cannot use again only once they have changed', async () => {
      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      writeFileSync(join(testDir, '.mcp-compression-proxy', 'servers.json'), JSON.stringify({ mcpServers: [] }));
      const project = join(testDir, 'servers.json');
      writeFileSync(project, '{"mcpServers": 7}');
      const { createConfigLoader } = await importLoader();
      const lines: string[] = [];
      const load = createConfigLoader({ log: (line: string) => lines.push(line) });
      const problem = () => {
        try {
          return load();
        } catch (error) {
          return error;
        }
      };

      expect(problem()).toMatchObject({ message: expect.stringContaining('/mcpServers: must be array') });
      const logged = lines.length;
      expect(logged).toBeGreaterThan(0);
      expect(problem()).toBe(problem());
      expect(lines).toHaveLength(logged);

      writeFileSync(project, JSON.stringify({ mcpServers: [{ name: 'fixed', command: 'x' }] }));
      expect(load()?.servers).toEqual([{ name: 'fixed', command: 'x' }]);

      // What the system refuses may be allowed later without the file changing.
      unlinkSync(project);
      mkdirSync(project);
      const refused = problem();
      expect(refused).toMatchObject({ code: 'EISDIR' });
      expect(problem()).not.toBe(refused);
      rmdirSync(project);
    });

    it('appends shareIgnoreEnv patterns from both files', async () => {
      mkdirSync(join(testDir, '.mcp-compression-proxy'), { recursive: true });
      writeFileSync(
        join(testDir, '.mcp-compression-proxy', 'servers.json'),
        JSON.stringify({ shareIgnoreEnv: ['TERM_*'], mcpServers: [] })
      );
      writeFileSync(
        join(testDir, 'servers.json'),
        JSON.stringify({ shareIgnoreEnv: ['EDITOR'], mcpServers: [{ name: 'p', command: 'x', share: 'global', cwd: 'tools' }] })
      );
      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();
      expect(result?.shareIgnoreEnv).toEqual(['TERM_*', 'EDITOR']);
      expect(result?.servers[0]).toMatchObject({ share: 'global', cwd: 'tools' });
    });

    it('leaves the newer sections unset when neither file has them', async () => {
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({
        mcpServers: [{ name: 'plain', command: 'npx' }],
      }));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result?.toolExposure).toBeUndefined();
      expect(result?.pinnedTools).toEqual([]);
      expect(result?.wholeOutputTools).toEqual([]);
      expect(result?.model).toBeUndefined();
      expect(result?.compressor).toBeUndefined();
    });

    it.each([
      ['auto', ['[Config] Tool exposure: auto (1 pinned pattern(s))']],
      ['full', []],
    ])('reads toolExposure %s, and says so when it is not the default', async (toolExposure, said) => {
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({
        toolExposure,
        pinnedTools: ['plain__read'],
        mcpServers: [{ name: 'plain', command: 'npx' }],
      }));

      const lines: string[] = [];
      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers({ log: (line: string) => lines.push(line) });

      expect(result?.toolExposure).toBe(toolExposure);
      expect(lines.filter((line) => line.includes('Tool exposure'))).toEqual(said);
    });

    it('uses maxConnectionAgeSeconds as a legacy soft-age alias', async () => {
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify({
        maxConnectionAgeSeconds: 1800,
        mcpServers: [{ name: 'legacy-server', command: 'npx' }],
      }));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result?.softMaxConnectionAgeSeconds).toBe(1800);
    });

    it('should handle empty environment variable substitution', async () => {
      const config = {
        mcpServers: [
          {
            name: 'test-server',
            command: 'npx',
            env: {
              MISSING_VAR: '${NONEXISTENT_VAR}',
            },
          },
        ],
      };

      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.servers[0].env?.MISSING_VAR).toBe('');
    });

    it('should load noCompress patterns from user config', async () => {
      const userConfigDir = join(testDir, '.mcp-compression-proxy');
      mkdirSync(userConfigDir, { recursive: true });

      const config = {
        mcpServers: [
          { name: 'test-server', command: 'npx' },
        ],
        noCompressTools: ['filesystem__*', '*__verbose*'],
      };

      writeFileSync(join(userConfigDir, 'servers.json'), JSON.stringify(config));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.noCompressPatterns).toEqual(['filesystem__*', '*__verbose*']);
    });

    it('should aggregate both exclude and noCompress patterns', async () => {
      const userConfigDir = join(testDir, '.mcp-compression-proxy');
      mkdirSync(userConfigDir, { recursive: true });

      const userConfig = {
        mcpServers: [{ name: 'user-server', command: 'node' }],
        excludeTools: ['user__*'],
        noCompressTools: ['filesystem__*'],
      };

      const projectConfig = {
        mcpServers: [{ name: 'project-server', command: 'npx' }],
        excludeTools: ['*__delete*'],
        noCompressTools: ['*__verbose*'],
      };

      writeFileSync(join(userConfigDir, 'servers.json'), JSON.stringify(userConfig));
      writeFileSync(join(testDir, 'servers.json'), JSON.stringify(projectConfig));

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result).not.toBeNull();
      expect(result!.excludePatterns).toEqual(['user__*', '*__delete*']);
      expect(result!.noCompressPatterns).toEqual(['filesystem__*', '*__verbose*']);
    });
  });

  describe('remote (HTTP) servers', () => {
    const writeProjectConfig = (server: Record<string, unknown>): void => {
      writeFileSync(
        join(testDir, 'servers.json'),
        JSON.stringify({ mcpServers: [server] })
      );
    };

    it('should load a url-only server', async () => {
      writeProjectConfig({
        name: 'remote',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
      });

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result!.servers[0].url).toBe('https://mcp.example.com/mcp');
      expect(result!.servers[0].command).toBeUndefined();
    });

    it('should expand ${VAR} in header values', async () => {
      // No expansion code was written for headers - this asserts the generic
      // recursion already covers them, so it stays covered if that changes.
      process.env.REMOTE_TEST_TOKEN = 'header-secret';

      writeProjectConfig({
        name: 'remote',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer ${REMOTE_TEST_TOKEN}' },
      });

      const { loadJSONServers } = await importLoader();
      const result = loadJSONServers();

      expect(result!.servers[0].headers?.Authorization).toBe('Bearer header-secret');

      delete process.env.REMOTE_TEST_TOKEN;
    });

    it('should reject url combined with command', async () => {
      writeProjectConfig({
        name: 'confused',
        command: 'npx',
        url: 'https://mcp.example.com/mcp',
      });

      const { loadJSONServers } = await importLoader();

      expect(() => loadJSONServers()).toThrow('Invalid server configuration');
    });

    it.each(['args', 'env', 'inheritEnv', 'cwd'])(
      'should reject url combined with %s, naming the field',
      async (field) => {
        const stdioOnly: Record<string, unknown> = {
          args: ['--flag'],
          env: { TOKEN: 'x' },
          inheritEnv: false,
          cwd: '/srv',
        };

        writeProjectConfig({
          name: 'confused',
          url: 'https://mcp.example.com/mcp',
          [field]: stdioOnly[field],
        });

        const { loadJSONServers } = await importLoader();

        expect(() => loadJSONServers()).toThrow(
          expect.objectContaining({
            message: expect.stringContaining(field) as unknown as string,
          })
        );
        expect(() => loadJSONServers()).toThrow('confused');
      }
    );

    it('should reject headers combined with command', async () => {
      // The mirror of the checks above: headers are an HTTP concept, so on a
      // spawned server they would be dropped in silence.
      writeProjectConfig({
        name: 'confused',
        command: 'npx',
        headers: { Authorization: 'Bearer x' },
      });

      const { loadJSONServers } = await importLoader();

      expect(() => loadJSONServers()).toThrow(
        expect.objectContaining({
          message: expect.stringContaining('headers') as unknown as string,
        })
      );
      expect(() => loadJSONServers()).toThrow('confused');
    });

    it('should still accept a stdio server with env and no headers', async () => {
      writeProjectConfig({
        name: 'plain',
        command: 'npx',
        env: { TOKEN: 'x' },
      });

      const { loadJSONServers } = await importLoader();

      expect(() => loadJSONServers()).not.toThrow();
    });
  });

  describe('getConfigPath', () => {
    it('should return user config path', async () => {
      const { getConfigPath } = await importLoader();
      const path = getConfigPath();

      expect(path).toContain('.mcp-compression-proxy');
      expect(path).toContain('servers.json');
    });

    it('should honor explicit configPath, context env, and process.env MCP_PROXY_CONFIG', async () => {
      const { getConfigPath, loadJSONServers } = await importLoader();
      const customDir = join(testDir, 'profiles');
      mkdirSync(customDir, { recursive: true });
      const profileA = join(customDir, 'a.json');
      const profileB = join(customDir, 'b.json');
      const projectFile = join(testDir, 'servers.json');
      const symlinkFile = join(customDir, 'linked.json');

      writeFileSync(profileA, JSON.stringify({ mcpServers: [{ name: 'from-a', command: 'node' }] }));
      writeFileSync(profileB, JSON.stringify({ mcpServers: [{ name: 'from-b', command: 'node' }] }));
      writeFileSync(projectFile, JSON.stringify({ mcpServers: [{ name: 'from-project', command: 'node' }] }));
      symlinkSync(projectFile, symlinkFile);

      const originalEnv = process.env.MCP_PROXY_CONFIG;
      try {
        // Explicit context.configPath takes precedence over env and merges with project config
        expect(getConfigPath({ configPath: ` ${profileA} ` })).toBe(resolve(profileA));
        const withContextPath = loadJSONServers({ configPath: profileA, cwd: testDir, env: { MCP_PROXY_CONFIG: profileB } });
        expect(withContextPath?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-a', 'from-project']);

        // context.env.MCP_PROXY_CONFIG takes precedence over process.env
        process.env.MCP_PROXY_CONFIG = profileA;
        const withContextEnv = loadJSONServers({ cwd: testDir, env: { MCP_PROXY_CONFIG: profileB } });
        expect(withContextEnv?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-b', 'from-project']);

        // process.env.MCP_PROXY_CONFIG is used when context omits configPath and env key
        const withProcessEnv = loadJSONServers({ cwd: testDir });
        expect(withProcessEnv?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-a', 'from-project']);

        // A client with an environment of its own does not get the file this process was started with
        const withOtherEnv = loadJSONServers({ cwd: testDir, env: {} });
        expect(withOtherEnv?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-project']);
        expect(getConfigPath({ env: {} })).toBe(join(testDir, '.mcp-compression-proxy', 'servers.json'));

        // Deduplicates when user config points directly to project servers.json
        const sameDirect = loadJSONServers({ configPath: projectFile, cwd: testDir });
        expect(sameDirect?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-project']);

        // Deduplicates when user config is a symlink to project servers.json
        const sameSymlink = loadJSONServers({ configPath: symlinkFile, cwd: testDir });
        expect(sameSymlink?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-project']);

        // Handles missing user config file gracefully when comparing against project config
        const missingUser = loadJSONServers({ configPath: join(customDir, 'missing.json'), cwd: testDir });
        expect(missingUser?.servers.map((s: MCPServerConfig) => s.name)).toEqual(['from-project']);
      } finally {
        if (originalEnv === undefined) {
          delete process.env.MCP_PROXY_CONFIG;
        } else {
          process.env.MCP_PROXY_CONFIG = originalEnv;
        }
        rmSync(customDir, { recursive: true, force: true });
      }
    });
  });
});
