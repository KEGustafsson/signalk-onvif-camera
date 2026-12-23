const LOGIN_STATUS_URL = '/skServer/loginStatus';
export const LOGIN_URL = '/admin/#/login';

/**
 * Whether a Signal K login status means the visitor must log in before the
 * server accepts their requests.
 */
export function isLoginRequired(loginStatus: unknown): boolean {
  if (typeof loginStatus !== 'object' || loginStatus === null) {
    return false;
  }
  const { authenticationRequired, readOnlyAccess, status } = loginStatus as Record<string, unknown>;
  return authenticationRequired === true && readOnlyAccess !== true && status !== 'loggedIn';
}

export async function fetchLoginRequired(): Promise<boolean> {
  try {
    const response = await fetch(LOGIN_STATUS_URL, { credentials: 'same-origin', cache: 'no-store' });
    return response.ok && isLoginRequired(await response.json());
  } catch (_error) {
    // An unreachable server is a connection problem, not a login problem.
    return false;
  }
}
