import { isLoginRequired } from '../src/auth';

describe('browser login detection', () => {
  test('requires a login only when the visitor has no access at all', () => {
    expect(isLoginRequired({ status: 'notLoggedIn', authenticationRequired: true, readOnlyAccess: false })).toBe(true);
    expect(isLoginRequired({ status: 'notLoggedIn', authenticationRequired: true, readOnlyAccess: true })).toBe(false);
    expect(isLoginRequired({ status: 'loggedIn', authenticationRequired: true, readOnlyAccess: false })).toBe(false);
    expect(isLoginRequired({ status: 'notLoggedIn', authenticationRequired: false })).toBe(false);
  });

  test('tolerates malformed responses', () => {
    expect(isLoginRequired(null)).toBe(false);
    expect(isLoginRequired('nope')).toBe(false);
  });
});
