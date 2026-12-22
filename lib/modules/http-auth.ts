/**
 * HTTP authentication for cameras: parsing the challenges a camera sends and
 * answering them (RFC 7616 Digest, RFC 7617 Basic).
 */

import { createHash } from 'crypto';

export interface AuthChallenge {
  /** Lower-case scheme name, e.g. "digest". */
  scheme: string;
  params: Record<string, string>;
}

export interface AuthRequestInfo {
  method: string;
  /** Request target exactly as sent on the request line. */
  uri: string;
  body: string;
  user: string;
  pass: string;
}

// Digest algorithm names (without the "-sess" suffix) and their Node.js names.
const HASH_ALGORITHMS: Record<string, string> = {
  'MD5': 'md5',
  'SHA-1': 'sha1',
  'SHA': 'sha1',
  'SHA-256': 'sha256',
  'SHA-512-256': 'sha512-256',
  'SHA-512': 'sha512'
};

// One scheme name, or one key=value parameter, with its leading separators.
const CHALLENGE_TOKEN = /[\s,]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)(?:\s*(=)\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]*)))?/y;

function getHashName(algorithm: string | undefined): string | undefined {
  return HASH_ALGORITHMS[(algorithm || 'MD5').toUpperCase().replace(/-SESS$/, '')];
}

/** Picks the quality of protection to use, or null when none is supported. */
function selectQop(qop: string | undefined): 'auth' | 'auth-int' | undefined | null {
  if (!qop) {
    return undefined;
  }
  const offered = qop.toLowerCase().split(',').map((value) => value.trim());
  if (offered.includes('auth')) {
    return 'auth';
  }
  return offered.includes('auth-int') ? 'auth-int' : null;
}

/**
 * Parses a WWW-Authenticate header. Node.js joins repeated headers with commas,
 * so one value may hold several challenges, for example Basic and Digest.
 */
export function parseChallenges(header: string | undefined): AuthChallenge[] {
  const challenges: AuthChallenge[] = [];
  const text = header ?? '';
  CHALLENGE_TOKEN.lastIndex = 0;
  for (let match = CHALLENGE_TOKEN.exec(text); match; match = CHALLENGE_TOKEN.exec(text)) {
    const [, name, equals, quoted, plain] = match;
    if (!equals) {
      challenges.push({ scheme: name.toLowerCase(), params: Object.create(null) as Record<string, string> });
    } else {
      const current = challenges[challenges.length - 1];
      if (current) {
        current.params[name.toLowerCase()] = quoted ?? plain;
      }
    }
  }
  return challenges;
}

/**
 * Picks the challenge to answer: the first supported Digest challenge, since
 * servers list them by preference, or else Basic, which reveals the password.
 */
export function selectChallenge(challenges: AuthChallenge[], allowBasic: boolean): AuthChallenge | undefined {
  return challenges.find(({ scheme, params }) => (
    scheme === 'digest' && Boolean(getHashName(params.algorithm)) && selectQop(params.qop) !== null
  )) ?? (allowBasic ? challenges.find(({ scheme }) => scheme === 'basic') : undefined);
}

// Node.js represents header values as one character per byte, while cameras use
// UTF-8 for user names and realms with other than ASCII characters.
function toHeaderText(text: string): string {
  return Buffer.from(text, 'utf8').toString('latin1');
}

function fromHeaderText(headerText: string): string {
  return Buffer.from(headerText, 'latin1').toString('utf8');
}

function quote(value: string): string {
  return '"' + value.replace(/(["\\])/g, '\\$1') + '"';
}

/**
 * Creates the Authorization header value answering a challenge.
 * @param nonceCount how many requests have used the challenge's nonce, including this one
 * @param cnonce a random text of the client, the same for all these requests
 */
export function createAuthorization(challenge: AuthChallenge, request: AuthRequestInfo, nonceCount: number, cnonce: string): string {
  const { user, pass } = request;
  if (challenge.scheme === 'basic') {
    return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  }

  const { algorithm, nonce = '', opaque, realm = '' } = challenge.params;
  const hashName = getHashName(algorithm);
  if (!hashName) {
    throw new Error('Unsupported digest algorithm: ' + algorithm);
  }
  const hash = (...parts: string[]): string => createHash(hashName).update(parts.join(':'), 'utf8').digest('hex');

  const qop = selectQop(challenge.params.qop);
  const nc = nonceCount.toString(16).padStart(8, '0');
  // The value of a quoted text does not include the backslashes that escape it.
  let ha1 = hash(user, fromHeaderText(realm.replace(/\\(.)/g, '$1')), pass);
  if (algorithm?.toUpperCase().endsWith('-SESS')) {
    ha1 = hash(ha1, nonce, cnonce);
  }
  const ha2 = qop === 'auth-int'
    ? hash(request.method, request.uri, hash(request.body))
    : hash(request.method, request.uri);

  // Realm, nonce and opaque are echoed exactly as received, still escaped.
  const fields = [
    `username=${quote(toHeaderText(user))}`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${request.uri}"`,
    `response="${qop ? hash(ha1, nonce, nc, cnonce, qop, ha2) : hash(ha1, nonce, ha2)}"`,
    // Sent even when the camera names no algorithm: some reject it otherwise.
    `algorithm=${algorithm || 'MD5'}`
  ];
  if (opaque !== undefined) {
    fields.push(`opaque="${opaque}"`);
  }
  if (qop) {
    fields.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  } else if (algorithm?.toUpperCase().endsWith('-SESS')) {
    fields.push(`cnonce="${cnonce}"`);
  }
  return 'Digest ' + fields.join(', ');
}
