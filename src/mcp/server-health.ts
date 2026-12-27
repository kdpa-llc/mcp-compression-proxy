import type { ServerStatus } from '../types/index.js';

export interface UnavailableServer {
  server: string;
  error: string;
}

/**
 * Servers whose tools are missing because they could not be reached. A listing
 * without them looks complete, and an agent would conclude that the tool it
 * needs does not exist. A connection closed for its age is not one of these:
 * it reopens on its next use.
 */
export function unavailableServers(statuses: ServerStatus[]): UnavailableServer[] {
  return statuses
    .filter((status) => !status.connected && status.state === 'failed')
    .map((status) => ({ server: status.name, error: status.lastError ?? 'not connected' }));
}
