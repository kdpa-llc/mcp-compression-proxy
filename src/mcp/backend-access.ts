import type { ServerStatus } from '../types/index.js';
import type { AuthFailureConfirmer, ManagedClientContext } from './client-manager.js';

/**
 * What a client of the proxy needs from its backend servers, by the names its
 * own configuration gives them.
 *
 * The standalone proxy hands its MCPClientManager over directly. A daemon
 * serving several clients hands each one a view of a shared pool instead,
 * where the same backend may go by a different name per client and every
 * client applies its own `excludeTools`.
 */
export interface BackendAccess {
  getConfiguredServerNames(): string[];
  /** Run work on a leased connection; see MCPClientManager.withClient. */
  withClient<T>(
    serverName: string,
    operation: (context: ManagedClientContext) => Promise<T>
  ): Promise<T>;
  isToolExcluded(serverName: string, toolName: string): boolean;
  getExcludePatterns(): string[];
  getAuthRecoveryPolicy(serverName: string): {
    authErrorPatterns: string[];
    authRetryTools: string[];
  };
  getAuthFailureConfirmer(): AuthFailureConfirmer | undefined;
  /**
   * This client's `callTimeout` for a server, in seconds; 0 means no limit.
   * Undefined, or absent, leaves the default to the caller.
   */
  getCallTimeout?(serverName: string): number | undefined;
  /** This client's own `timeout` for a server, in seconds, when it set one. */
  getConnectTimeout?(serverName: string): number | undefined;
  getServerStatuses(): ServerStatus[];
}
