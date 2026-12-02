import { testkitHttpCall } from './http.js';
import { createTestSession, sessionHeaders, type TestSession } from './personas.js';

export interface UiSessionHarness {
  readonly session: TestSession;
  mount(input: {
    viewId: string;
    props?: Record<string, unknown>;
  }): Promise<{ status: number; body: unknown }>;
  action(input: {
    sessionId: string;
    actionId: string;
    payload?: unknown;
  }): Promise<{ status: number; body: unknown }>;
  unmount(sessionId: string): Promise<{ status: number; body: unknown }>;
}

/**
 * UI session helpers against the real runner UI gateway (Phase 10).
 */
export async function createUiSessionHarness(
  port: number,
  adminKey: string,
  as?: string,
): Promise<UiSessionHarness> {
  const session = await createTestSession(port, adminKey, as);
  const headers = sessionHeaders(session);
  return {
    session,
    async mount(input) {
      const res = await testkitHttpCall(port, 'POST', '/api/ui/mount', {
        headers,
        body: { viewId: input.viewId, props: input.props ?? {} },
      });
      return { status: res.status, body: res.body };
    },
    async action(input) {
      const res = await testkitHttpCall(port, 'POST', '/api/ui/action', {
        headers,
        body: {
          sessionId: input.sessionId,
          actionId: input.actionId,
          payload: input.payload ?? null,
        },
      });
      return { status: res.status, body: res.body };
    },
    async unmount(sessionId) {
      const res = await testkitHttpCall(port, 'POST', '/api/ui/unmount', {
        headers,
        body: { sessionId },
      });
      return { status: res.status, body: res.body };
    },
  };
}
