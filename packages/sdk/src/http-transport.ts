import {
  PlatformError,
  wireErrorSchema,
  type CallOptions,
  type CapabilityDiscovery,
  type HandshakeRequest,
  type HandshakeResponse,
  type InvocationRequest,
  type InvocationResponse,
  type Transport,
  type TransportOperation,
  type WireResult,
} from '@meitheal/contracts';

/**
 * Wire transport over HTTP using only Web-standard APIs (`fetch`), so it runs unchanged in browsers,
 * Workers and Node. It speaks the same `POST <baseUrl>/rpc/<operation>` JSON protocol to the local runner
 * and to a hosted runtime. Credentials are supplied by the caller (`headers`, `credentials`); the client
 * never invents identity: the server derives the caller scope from the credential.
 */
export interface HttpTransportOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  /** Headers for every request, e.g. `{ authorization: 'Bearer ...' }` or `{ 'x-csrf-token': ... }`. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Browser shells use `'include'` (cookie session). Default `'omit'`. */
  credentials?: 'omit' | 'same-origin' | 'include';
  /** Transport-level timeout; protocol deadlines are separate. Default 60 000 ms. */
  timeoutMs?: number;
}

export interface HttpTransport extends Transport {
  /** Send an arbitrary payload to an operation, bypassing client typing (conformance and diagnostics). */
  sendRaw(
    operation: TransportOperation,
    payload: unknown,
    options?: CallOptions,
  ): Promise<WireResult<unknown>>;
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PlatformError('INVALID_REQUEST', 'baseUrl must be an absolute http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PlatformError('INVALID_REQUEST', 'baseUrl must be an http(s) URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new PlatformError('INVALID_REQUEST', 'baseUrl must not embed credentials');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function createHttpTransport(options: HttpTransportOptions): HttpTransport {
  const base = normalizeBaseUrl(options.baseUrl);
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 60_000;

  const sendRaw: HttpTransport['sendRaw'] = async (operation, payload, callOptions) => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    callOptions?.signal?.addEventListener('abort', onAbort, { once: true });
    if (callOptions?.signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await doFetch(`${base}/rpc/${operation}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            ...(await options.headers?.()),
          },
          body: JSON.stringify(payload === undefined ? {} : payload),
          credentials: options.credentials ?? 'omit',
          redirect: 'error', // never replay credentials to a redirect target
          signal: controller.signal,
        });
      } catch (error) {
        if (callOptions?.signal?.aborted) throw new PlatformError('CANCELLED', 'Call cancelled');
        if (controller.signal.aborted) {
          throw new PlatformError('DEADLINE_EXCEEDED', 'Transport timed out', { retryable: true });
        }
        throw new PlatformError('INTERNAL', 'Could not reach the runtime', {
          retryable: true,
          cause: error,
        });
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new PlatformError(
          'INTERNAL',
          `Runtime returned a non-JSON response (HTTP ${response.status})`,
        );
      }
      if (typeof body === 'object' && body !== null && 'ok' in body) {
        const record = body as { ok: unknown; value?: unknown; error?: unknown };
        if (record.ok === true && 'value' in record) return { ok: true, value: record.value };
        if (record.ok === false) {
          const error = wireErrorSchema.safeParse(record.error);
          if (error.success) return { ok: false, error: error.data };
        }
      }
      throw new PlatformError(
        'INTERNAL',
        `Runtime returned an unreadable response (HTTP ${response.status})`,
      );
    } finally {
      clearTimeout(timer);
      callOptions?.signal?.removeEventListener('abort', onAbort);
    }
  };

  return {
    sendRaw,
    handshake: (request: HandshakeRequest, o) =>
      sendRaw('handshake', request, o) as Promise<WireResult<HandshakeResponse>>,
    invoke: (request: InvocationRequest, o) =>
      sendRaw('invoke', request, o) as Promise<WireResult<InvocationResponse>>,
    capabilities: (o) =>
      sendRaw('capabilities', undefined, o) as Promise<WireResult<CapabilityDiscovery>>,
  };
}
