import { createHash } from 'crypto';

import { createAuthorization, parseChallenges, selectChallenge } from '../lib/modules/http-auth';
import type { AuthChallenge } from '../lib/modules/http-auth';

const request = { method: 'GET', uri: '/dir/index.html', body: '', user: 'Mufasa', pass: 'Circle of Life' };

function select(header: string): AuthChallenge {
  const challenge = selectChallenge(parseChallenges(header), true);
  if (!challenge) {
    throw new Error('No challenge was selected');
  }
  return challenge;
}

function field(authorization: string, name: string): string | undefined {
  const match = authorization.match(new RegExp(`(?:^Digest |, )${name}=(?:"((?:[^"\\\\]|\\\\.)*)"|([^,]*))`));
  return match?.[1] ?? match?.[2];
}

describe('parseChallenges', () => {
  test('parses quoted values containing commas, equals signs and escapes', () => {
    expect(parseChallenges('Digest realm="Cameras, \\"Office\\" a=b", nonce="n==", qop="auth,auth-int", algorithm=MD5')).toEqual([{
      scheme: 'digest',
      params: { realm: 'Cameras, \\"Office\\" a=b', nonce: 'n==', qop: 'auth,auth-int', algorithm: 'MD5' }
    }]);
  });

  test('separates challenges that Node.js joined into one header', () => {
    const challenges = parseChallenges('Basic realm="x", Digest realm="a", nonce="1", algorithm=SHA-256, Digest realm="a", nonce="2", algorithm=MD5');
    expect(challenges.map(({ scheme, params }) => [scheme, params.nonce])).toEqual([['basic', undefined], ['digest', '1'], ['digest', '2']]);
  });

  test('tolerates missing, empty and malformed headers', () => {
    expect(parseChallenges(undefined)).toEqual([]);
    expect(parseChallenges('')).toEqual([]);
    expect(parseChallenges('realm="no scheme"')).toEqual([]);
    expect(parseChallenges('Digest realm="unterminated')).toHaveLength(1);
  });
});

describe('selectChallenge', () => {
  test('prefers Digest over Basic, whatever the order', () => {
    expect(select('Basic realm="x", Digest realm="x", nonce="1"').scheme).toBe('digest');
    expect(select('Digest realm="x", nonce="1", Basic realm="x"').scheme).toBe('digest');
  });

  test('skips Digest challenges it cannot answer', () => {
    expect(select('Digest nonce="1", algorithm=FOO-1, Digest nonce="2", algorithm=MD5').params.nonce).toBe('2');
    expect(select('Digest nonce="1", algorithm=FOO-1, Basic realm="x"').scheme).toBe('basic');
    expect(selectChallenge(parseChallenges('Digest nonce="1", algorithm=FOO-1'), true)).toBeUndefined();
    expect(selectChallenge(parseChallenges('Digest nonce="1", qop="unknown"'), true)).toBeUndefined();
    expect(selectChallenge(parseChallenges('Negotiate'), true)).toBeUndefined();
  });

  test('ignores Basic unless it is allowed', () => {
    expect(selectChallenge(parseChallenges('Basic realm="x"'), false)).toBeUndefined();
  });
});

describe('createAuthorization', () => {
  // Checks a response against a straightforward reading of RFC 7616.
  function expectedResponse(authorization: string, algorithm: string, a2: string): string {
    const hash = (value: string): string => createHash(algorithm).update(value).digest('hex');
    const value = (name: string): string => field(authorization, name) ?? '';
    return hash([
      hash(`${request.user}:${value('realm')}:${request.pass}`),
      value('nonce'), value('nc'), value('cnonce'), value('qop'), hash(a2)
    ].join(':'));
  }

  test.each([['MD5', 'md5'], ['SHA-256', 'sha256'], ['SHA-512-256', 'sha512-256']])('answers a %s challenge', (algorithm, hashName) => {
    const authorization = createAuthorization(select(`Digest realm="r", nonce="n", opaque="o", qop="auth", algorithm=${algorithm}`), request, 10, 'c1');
    expect(field(authorization, 'nc')).toBe('0000000a');
    expect(field(authorization, 'algorithm')).toBe(algorithm);
    expect(field(authorization, 'opaque')).toBe('o');
    expect(field(authorization, 'response')).toBe(expectedResponse(authorization, hashName, 'GET:/dir/index.html'));
  });

  test('covers the body when only auth-int is offered', () => {
    const authorization = createAuthorization(select('Digest realm="r", nonce="n", qop="auth-int"'), { ...request, body: 'hello' }, 1, 'c1');
    const bodyHash = createHash('md5').update('hello').digest('hex');
    expect(field(authorization, 'qop')).toBe('auth-int');
    expect(field(authorization, 'response')).toBe(expectedResponse(authorization, 'md5', `GET:/dir/index.html:${bodyHash}`));
  });

  test('matches the RFC 2617 example for challenges without qop', () => {
    const authorization = createAuthorization(
      select('Digest realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"'),
      { ...request, pass: 'Circle Of Life' },
      1,
      'c1'
    );
    expect(field(authorization, 'response')).toBe('670fd8c2df070c60b045671b8b24ff02');
    expect(authorization).not.toMatch(/qop=|nc=|cnonce=/);
  });

  test('uses the client nonce in session algorithms', () => {
    const authorization = createAuthorization(select('Digest realm="r", nonce="n", qop="auth", algorithm=MD5-sess'), request, 1, 'c1');
    const md5 = (value: string): string => createHash('md5').update(value).digest('hex');
    const cnonce = field(authorization, 'cnonce');
    const ha1 = md5(`${md5('Mufasa:r:Circle of Life')}:n:${cnonce}`);
    expect(field(authorization, 'response')).toBe(md5(`${ha1}:n:00000001:${cnonce}:auth:${md5('GET:/dir/index.html')}`));
  });

  test('escapes the user name so that it cannot inject other fields', () => {
    const authorization = createAuthorization(select('Digest realm="r", nonce="n"'), { ...request, user: 'a", uri="/x' }, 1, 'c1');
    expect(authorization).toMatch(/^Digest username="a\\", uri=\\"\/x", realm="r", /);
  });

  test('sends and hashes other than ASCII characters as UTF-8', () => {
    // As Node.js presents a header with UTF-8 bytes.
    const realm = Buffer.from('skärgård').toString('latin1');
    const authorization = createAuthorization(select(`Digest realm="${realm}", nonce="n"`), { ...request, user: 'łódź' }, 1, 'c1');
    expect(Buffer.from(authorization, 'latin1').toString('utf8')).toContain('username="łódź", realm="skärgård"');
    const md5 = (value: string): string => createHash('md5').update(value).digest('hex');
    expect(field(authorization, 'response')).toBe(md5(`${md5('łódź:skärgård:Circle of Life')}:n:${md5('GET:/dir/index.html')}`));
  });

  test('hashes a realm without the backslashes that escape it, but returns it unchanged', () => {
    const authorization = createAuthorization(select('Digest realm="the \\"bow\\"", nonce="n"'), request, 1, 'c1');
    expect(authorization).toContain('realm="the \\"bow\\""');
    const md5 = (value: string): string => createHash('md5').update(value).digest('hex');
    expect(field(authorization, 'response')).toBe(md5(`${md5('Mufasa:the "bow":Circle of Life')}:n:${md5('GET:/dir/index.html')}`));
  });

  test('encodes Basic credentials as UTF-8', () => {
    const authorization = createAuthorization(select('Basic realm="r"'), { ...request, user: 'jörg', pass: 'pä:ss' }, 1, '');
    expect(Buffer.from(authorization.replace('Basic ', ''), 'base64').toString('utf8')).toBe('jörg:pä:ss');
  });
});
