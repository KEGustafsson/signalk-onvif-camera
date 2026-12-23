/**
 * The HTTP client for talking to cameras, used for SOAP commands and snapshots.
 *
 * Cameras are untrusted, flaky peers: every request is limited in time and size
 * and ends in exactly one result or error. Credentials are only sent when a
 * camera asks for them, and an answered Digest challenge is reused, so a steady
 * stream of snapshots costs one request per frame instead of two.
 */

import { randomBytes } from 'crypto';
import type { ClientRequest, IncomingHttpHeaders, RequestOptions } from 'http';
import type { AuthChallenge } from './http-auth';

const mHttp = require('http') as typeof import('http');
const mHttps = require('https') as typeof import('https');
const { createAuthorization, parseChallenges, selectChallenge } = require('./http-auth') as typeof import('./http-auth');
const { getServerTime } = require('../server-clock') as typeof import('../server-clock');

export interface HttpRequest {
  url: URL;
  method?: 'GET' | 'POST';
  headers?: Record<string, string | number>;
  body?: string;
  user?: string;
  pass?: string;
  /** Milliseconds the camera may stay silent. */
  timeout: number;
  /** Milliseconds the whole exchange may take. */
  deadline: number;
  /** Largest accepted response body in bytes. */
  maxSize: number;
  /** Whether to reveal the password to a camera that offers nothing better. */
  allowBasicAuth?: boolean;
  /**
   * Whether it makes no difference if the camera carries out the request twice.
   * Then it is repeated when the camera closes the connection without an answer.
   * By default, only GET requests are.
   */
  isRepeatable?: boolean;
}

interface Answer {
  statusCode: number;
  statusMessage: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface HttpResponse extends Answer {
  /** Whether the camera may have carried out the same request before this answer. */
  isRepeated: boolean;
}

/** A request that ended without a complete response. */
export class RequestError extends Error {
  /**
   * @param wasSent whether the camera may have received the request, and thus
   *   carried it out, even though its response is missing
   */
  constructor(message: string, readonly wasSent: boolean) {
    super(message);
    this.name = 'RequestError';
  }
}

/** A camera's answer that it does not accept the credentials. */
export class UnauthorizedError extends Error {}

/** The cause of a refusal that may only concern the repetition of a request. */
export class RepeatedRequestError extends Error {}

interface AuthSession {
  challenge: AuthChallenge;
  /** The same for all requests, because "-sess" algorithms derive the key from the first one. */
  cnonce: string;
  nonceCount: number;
  usedAt: number;
  /** False once the camera has shown that it accepts each nonce only once. */
  isReusable: boolean;
}

/** The camera has closed an idle connection, possibly just before it was reused. */
class StaleConnectionError extends RequestError {}

const MAX_AUTH_SESSIONS = 256;
// A nonce rejected this soon after it was accepted has not simply expired.
const NONCE_LIFETIME_MS = 5000;
// By origin, and separately for requests that may not answer a Basic challenge.
const authSessions = new Map<string, AuthSession>();

function storeAuthSession(key: string, session: AuthSession): void {
  authSessions.delete(key);
  authSessions.set(key, session);
  if (authSessions.size > MAX_AUTH_SESSIONS) {
    authSessions.delete(authSessions.keys().next().value as string);
  }
}

function sendOnce(request: HttpRequest, authorization: string | undefined, remaining: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const { body, url } = request;
    const isTls = url.protocol === 'https:';
    if (!isTls && url.protocol !== 'http:') {
      reject(new RequestError('Unsupported protocol: ' + url.protocol, false));
      return;
    }
    const options: RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: url.port || (isTls ? 443 : 80),
      path: url.pathname + url.search,
      method: request.method ?? 'GET',
      headers: {
        ...request.headers,
        ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }),
        ...(authorization === undefined ? {} : { Authorization: authorization })
      },
      timeout: request.timeout
    };

    // The listeners stay attached after the outcome is known: a socket may fail
    // later, and an 'error' event without a listener would crash the server.
    let req: ClientRequest | undefined = undefined;
    let wasSent = false;
    const succeed = (response: Answer): void => {
      clearTimeout(deadlineTimer);
      resolve(response);
    };
    let challenge: Answer | null = null;
    const fail = (message: string, ErrorType = RequestError): void => {
      clearTimeout(deadlineTimer);
      if (challenge) {
        resolve(challenge);
      } else {
        reject(new ErrorType(message, wasSent));
      }
      req?.destroy();
    };
    const deadlineTimer = setTimeout(() => fail('The camera took too long to respond'), remaining);

    try {
      req = (isTls ? mHttps : mHttp).request(options, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const createResponse = (): Answer => ({
          statusCode: res.statusCode ?? 0,
          statusMessage: res.statusMessage ?? '',
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
        if (res.statusCode === 401) {
          // The headers are all it takes to authenticate, even if the rest is lost.
          challenge = createResponse();
        }
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > request.maxSize) {
            fail(`The response exceeds ${request.maxSize} bytes`);
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => fail(error.message));
        res.on('close', () => fail('The response was aborted'));
        res.on('end', () => succeed(createResponse()));
      });
      req.on('finish', () => {
        wasSent = true;
      });
      req.on('timeout', () => fail('The camera did not respond in time'));
      req.on('error', (error: NodeJS.ErrnoException) => {
        fail(error.message, req?.reusedSocket && error.code === 'ECONNRESET' ? StaleConnectionError : RequestError);
      });
      // As a string, the body would be sent together with the headers, and Node.js
      // would then encode the headers like the body.
      req.end(body === undefined ? undefined : Buffer.from(body, 'utf8'));
    } catch (error) {
      // Thrown synchronously for unusable URLs, e.g. unescaped characters.
      fail((error as Error).message);
    }
  });
}

/** All that is sent and received for one request. */
interface Exchange {
  startedAt: number;
  /** Whether the camera may have carried out the request although it was sent again. */
  isRepeated: boolean;
}

async function send(request: HttpRequest, authorization: string | undefined, exchange: Exchange): Promise<Answer> {
  const remaining = (): number => Math.max(1, request.deadline - (getServerTime() - exchange.startedAt));
  const isRepeatable = request.isRepeatable ?? (request.method ?? 'GET') === 'GET';
  try {
    return await sendOnce(request, authorization, remaining());
  } catch (error) {
    // Most likely the camera never saw the request, but there is no way to tell.
    if (!(error instanceof StaleConnectionError) || (error.wasSent && !isRepeatable)) {
      throw error;
    }
    exchange.isRepeated ||= error.wasSent;
    return sendOnce(request, authorization, remaining());
  }
}

/** Finds an error of a type among an error and the errors that caused it. */
function findCause<T extends Error>(error: unknown, type: new (...args: never[]) => T): T | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof type) {
      return cause;
    }
  }
  return null;
}

/** Whether an error means that the camera did not respond at all. */
export function isNoResponse(error: unknown): boolean {
  return findCause(error, RequestError) !== null;
}

/** Whether a camera may have carried out a command that failed with an error. */
export function isOutcomeUnknown(error: unknown): boolean {
  return findCause(error, RequestError)?.wasSent === true || findCause(error, RepeatedRequestError) !== null;
}

export function isUnauthorized(error: unknown): boolean {
  return findCause(error, UnauthorizedError) !== null;
}

/** Sends a request, authenticating with the given credentials when asked to. */
export async function httpRequest(request: HttpRequest): Promise<HttpResponse> {
  const exchange: Exchange = { startedAt: getServerTime(), isRepeated: false };
  try {
    const response = await authenticate(request, exchange);
    return { ...response, isRepeated: exchange.isRepeated };
  } catch (error) {
    throw exchange.isRepeated ? new RequestError((error as Error).message, true) : error;
  }
}

async function authenticate(request: HttpRequest, exchange: Exchange): Promise<Answer> {
  const { user, pass = '', url } = request;
  if (!user) {
    return send(request, undefined, exchange);
  }

  const isBasicAllowed = request.allowBasicAuth === true;
  const sessionKey = `${url.origin} ${isBasicAllowed}`;
  const authorize = (session: AuthSession): string => {
    session.nonceCount += 1;
    session.usedAt = getServerTime();
    return createAuthorization(session.challenge, {
      method: request.method ?? 'GET',
      uri: url.pathname + url.search,
      body: request.body ?? '',
      user,
      pass
    }, session.nonceCount, session.cnonce);
  };

  const known = authSessions.get(sessionKey);
  const reused = known?.isReusable ? known : undefined;
  const isFirstReuse = reused?.nonceCount === 1 && exchange.startedAt - reused.usedAt < NONCE_LIFETIME_MS;
  const response = await send(request, reused && authorize(reused), exchange);
  if (response.statusCode !== 401) {
    return response;
  }

  const challenge = selectChallenge(parseChallenges(response.headers['www-authenticate']), isBasicAllowed);
  if (!challenge) {
    return response;
  }
  const session: AuthSession = {
    challenge,
    cnonce: randomBytes(8).toString('hex'),
    nonceCount: 0,
    usedAt: 0,
    isReusable: known?.isReusable !== false && !isFirstReuse
  };
  const retried = await send(request, authorize(session), exchange);
  if (retried.statusCode === 401) {
    // Wrong credentials. Start afresh next time, when they may have changed.
    authSessions.delete(sessionKey);
  } else {
    storeAuthSession(sessionKey, session);
  }
  return retried;
}
