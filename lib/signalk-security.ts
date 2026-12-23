/**
 * Signal K authentication for the plugin's own WebSocket endpoint, and for HTTP
 * responses that go on for a long time.
 *
 * HTTP routes and PUT handlers are protected by the server before they reach
 * the plugin, but a WebSocket upgrade never passes through Express: for those,
 * "authentication and authorization are the plugin's responsibility" (see
 * registerWebSocket() in the Signal K plugin API). The helpers here apply the
 * same checks the server applies to its own WebSocket streams.
 */

import type { IncomingMessage } from 'http';

export interface SecurityStrategyLike {
  /** Attaches the principal to the request. Throws when access is denied. */
  authorizeWS?(request: IncomingMessage): void;
  /** Provided by recent servers. */
  hasAdminAccess?(request: IncomingMessage): boolean;
  isDummy?(): boolean;
  shouldAllowPut?(request: IncomingMessage, context: string, source: string | null, path: string): boolean;
}

/** The request properties that Express middleware would normally provide. */
interface UpgradeRequest extends IncomingMessage {
  cookies?: Record<string, string>;
  query?: Record<string, string>;
  /** Set by authorizeWS(). */
  skPrincipal?: { permissions?: string };
}

function decodeCookieValue(value: string): string {
  const unquoted = value.startsWith('"') && value.endsWith('"') && value.length > 1 ? value.slice(1, -1) : value;
  try {
    return decodeURIComponent(unquoted);
  } catch (_error) {
    return unquoted;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies = Object.create(null) as Record<string, string>;
  (header ?? '').split(';').forEach((pair) => {
    const separator = pair.indexOf('=');
    if (separator < 1) {
      return;
    }
    const name = pair.slice(0, separator).trim();
    // The first occurrence wins, as in every common cookie parser.
    if (name && !(name in cookies)) {
      cookies[name] = decodeCookieValue(pair.slice(separator + 1).trim());
    }
  });
  return cookies;
}

function parseCredentials(request: IncomingMessage): Required<Pick<UpgradeRequest, 'cookies' | 'query'>> {
  return {
    cookies: parseCookies(request.headers?.cookie),
    query: Object.fromEntries(new URL(request.url || '/', 'ws://localhost').searchParams)
  };
}

/**
 * Whether a WebSocket client may connect (or stay connected) at all.
 *
 * Fails closed: a security strategy that cannot authenticate WebSocket requests
 * rejects them. Without a strategy the server has no concept of security.
 */
export function isWsAuthenticated(strategy: SecurityStrategyLike | undefined, request: IncomingMessage): boolean {
  if (!strategy) {
    return true;
  }
  if (typeof strategy.authorizeWS !== 'function') {
    return false;
  }

  const upgradeRequest = request as UpgradeRequest;
  try {
    Object.assign(upgradeRequest, parseCredentials(request));
    strategy.authorizeWS(upgradeRequest);
    return true;
  } catch (_error) {
    return false;
  }
}

/**
 * Whether the sender of an HTTP request that the server has let through still has
 * access. The server only asks once, when the request arrives.
 */
export function isStillAuthenticated(strategy: SecurityStrategyLike | undefined, request: object): boolean {
  if (typeof strategy?.authorizeWS !== 'function') {
    // There is no way to tell, so the server's decision stands.
    return true;
  }
  try {
    // A copy, because Express does not allow every property to be replaced.
    const { cookies, query } = parseCredentials(request as IncomingMessage);
    strategy.authorizeWS(Object.create(request, {
      cookies: { value: cookies },
      query: { value: query },
      skPrincipal: { value: undefined, writable: true },
      skIsAuthenticated: { value: undefined, writable: true }
    }) as IncomingMessage);
    return true;
  } catch (_error) {
    return false;
  }
}

/**
 * Whether an authenticated WebSocket client may change something. This is the
 * check the server runs for PUT requests, so user levels and access control
 * lists apply to the plugin's WebSocket commands exactly as they do to PUTs.
 */
export function isWsWriteAllowed(strategy: SecurityStrategyLike | undefined, request: IncomingMessage, path: string): boolean {
  if (!strategy) {
    return true;
  }
  return typeof strategy.shouldAllowPut === 'function'
    && strategy.shouldAllowPut(request, 'vessels.self', null, path) === true;
}

/** Whether a WebSocket client may change the configuration. */
export function isWsAdmin(strategy: SecurityStrategyLike | undefined, request: IncomingMessage): boolean {
  if (!strategy || strategy.isDummy?.() === true) {
    return true;
  }
  // Finds out who the user is now, as the connection may have been open for long.
  if (!isWsAuthenticated(strategy, request)) {
    return false;
  }
  return typeof strategy.hasAdminAccess === 'function'
    ? strategy.hasAdminAccess(request) === true
    : (request as UpgradeRequest).skPrincipal?.permissions === 'admin';
}
