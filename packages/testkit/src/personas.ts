import { testkitHttpCall } from './http.js';

export type LocalPersonaRole = 'owner' | 'developer' | 'member' | 'viewer';

export interface TestSession {
  readonly cookie: string;
  readonly csrf: string;
  readonly userId: string;
  readonly origin: string;
  readonly role?: LocalPersonaRole;
}

/**
 * Mint a browser session via admin exchange (requires runner `testMode: true` to sign in as non-owner).
 * `asUserId` is a user id (not a role name). Omit for the workspace owner.
 */
export async function createTestSession(
  port: number,
  adminKey: string,
  asUserId?: string,
): Promise<TestSession> {
  const origin = `http://127.0.0.1:${port}`;
  const ex = await testkitHttpCall(port, 'POST', '/_admin/exchange', {
    headers: { authorization: `Bearer ${adminKey}` },
    body: asUserId ? { as: asUserId } : {},
  });
  if (ex.status !== 200) {
    throw new Error(`admin exchange failed: ${ex.status} ${JSON.stringify(ex.body)}`);
  }
  const data = (ex.body as { data: { userId: string; code: string } }).data;
  const login = await testkitHttpCall(port, 'POST', '/auth/exchange', {
    headers: { origin },
    body: { code: data.code },
  });
  if (login.status !== 200) {
    throw new Error(`auth exchange failed: ${login.status} ${JSON.stringify(login.body)}`);
  }
  const setCookie = login.headers['set-cookie'];
  const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!cookieHeader) throw new Error('auth exchange missing set-cookie');
  const cookie = cookieHeader.split(';')[0]!;
  const csrf = (login.body as { data: { csrfToken: string } }).data.csrfToken;
  return {
    cookie,
    csrf,
    userId: data.userId,
    origin,
  };
}

export function sessionHeaders(
  session: Pick<TestSession, 'cookie' | 'csrf' | 'origin'>,
): Record<string, string> {
  return {
    cookie: session.cookie,
    origin: session.origin,
    'x-csrf-token': session.csrf,
  };
}

/** Create a named local persona (admin) and return a session for that user id. */
export async function ensurePersonaSession(
  port: number,
  adminKey: string,
  input: { displayName: string; role: Exclude<LocalPersonaRole, 'owner'>; email?: string },
): Promise<TestSession> {
  const create = await testkitHttpCall(port, 'POST', '/_admin/users', {
    headers: { authorization: `Bearer ${adminKey}` },
    body: {
      displayName: input.displayName,
      role: input.role,
      ...(input.email !== undefined ? { email: input.email } : {}),
    },
  });
  if (create.status !== 200 && create.status !== 201) {
    throw new Error(`create persona failed: ${create.status} ${JSON.stringify(create.body)}`);
  }
  const userId = (create.body as { data: { user: { id: string } } }).data.user.id;
  const session = await createTestSession(port, adminKey, userId);
  return { ...session, role: input.role };
}
