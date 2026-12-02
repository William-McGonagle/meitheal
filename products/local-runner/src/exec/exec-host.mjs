/**
 * Trusted-development function host. Spawned by the runner supervisor via process.execPath.
 *
 * Host-access limitations (NOT a security sandbox — trusted developer-reviewed code only):
 * - Node `--permission` (when enabled by the supervisor) denies child_process, worker_threads,
 *   native addons, and FS outside the artifact + this host script allowlist.
 * - Network is NOT blocked by `--permission` on Node 24: outbound sockets/DNS remain possible.
 * - This process still runs with the OS user's privileges for anything permission flags do not cover.
 * - Worker API parity is best-effort (crypto, TextEncoder/Decoder, structuredClone present;
 *   fetch may be absent or limited; no Node fs/child_process intended in app bundles).
 *
 * Never receives secrets or workspace paths beyond the artifact directory in argv/env.
 */

import { pathToFileURL } from 'node:url';

const MAX_IPC_BYTES = 1_048_576;

/** @type {Map<string, { resolve: (v: unknown) => void, reject: (e: Error) => void }>} */
const pendingCtx = new Map();
/** @type {Map<string, AbortController>} */
const inFlight = new Map();

function send(msg) {
  const size = Buffer.byteLength(JSON.stringify(msg), 'utf8');
  if (size > MAX_IPC_BYTES) {
    process.send?.({
      v: 1,
      type: 'fatal',
      detail: 'IPC message exceeds size limit',
    });
    return;
  }
  process.send?.(msg);
}

function wireError(code, message, retryable = false, correlationId) {
  const err = { code, message, retryable };
  if (correlationId !== undefined) err.correlationId = correlationId;
  return err;
}

function platformErrorFromWire(wire) {
  const e = new Error(wire?.message ?? 'error');
  e.name = 'PlatformError';
  e.code = wire?.code ?? 'INTERNAL';
  e.retryable = wire?.retryable === true;
  e.correlationId = wire?.correlationId;
  e.details = wire?.details;
  return e;
}

function ctxCall(invocationId, correlationId, method, args) {
  const id = `ctx_${Math.random().toString(36).slice(2)}_${Date.now()}`;
  return new Promise((resolve, reject) => {
    pendingCtx.set(id, { resolve, reject });
    send({
      v: 1,
      type: 'ctx_call',
      id,
      invocationId,
      correlationId,
      method,
      args,
    });
  });
}

function buildCtx(invocationId, correlationId, auth) {
  const log = (level) => (message, fields) => {
    const payload = {
      v: 1,
      type: 'log',
      invocationId,
      correlationId,
      level,
      message:
        typeof message === 'string' ? message.slice(0, 2000) : String(message).slice(0, 2000),
    };
    if (fields && typeof fields === 'object') {
      try {
        const json = JSON.stringify(fields);
        if (json.length <= 8_000) payload.fields = JSON.parse(json);
      } catch {
        /* drop non-json fields */
      }
    }
    send(payload);
  };

  const roles = Object.freeze([...(auth?.roles ?? [])]);
  const userId = auth?.userId ?? null;
  const serviceId = auth?.serviceId ?? null;

  function toBase64(data) {
    if (typeof data === 'string') {
      return Buffer.from(data, 'utf8').toString('base64');
    }
    if (data instanceof Uint8Array) {
      return Buffer.from(data).toString('base64');
    }
    throw platformErrorFromWire(
      wireError('VALIDATION_FAILED', 'storage.put data must be string or Uint8Array'),
    );
  }

  return {
    auth: {
      userId,
      roles,
      /** Service principal id for API-key callers (null otherwise). Derived by the runner. */
      serviceId,
      requireUser() {
        if (!userId) {
          throw platformErrorFromWire(wireError('UNAUTHENTICATED', 'User required'));
        }
        return { userId, roles };
      },
    },
    users: {
      async get(id) {
        return ctxCall(invocationId, correlationId, 'users.get', [String(id)]);
      },
      async list(opts) {
        return ctxCall(invocationId, correlationId, 'users.list', [
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
    },
    permissions: {
      async list() {
        return ctxCall(invocationId, correlationId, 'permissions.list', []);
      },
      async has(permission) {
        return ctxCall(invocationId, correlationId, 'permissions.has', [String(permission)]);
      },
    },
    config: {
      async get(key) {
        return ctxCall(invocationId, correlationId, 'config.get', [String(key)]);
      },
      async getSecret(key) {
        return ctxCall(invocationId, correlationId, 'config.getSecret', [String(key)]);
      },
    },
    log: {
      info: log('info'),
      warn: log('warn'),
      error: log('error'),
    },
    apps: {
      async call(contractId, input, opts) {
        return ctxCall(invocationId, correlationId, 'apps.call', [
          String(contractId),
          input ?? null,
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
    },
    events: {
      async emit(eventType, payload, opts) {
        return ctxCall(invocationId, correlationId, 'events.emit', [
          String(eventType),
          payload ?? null,
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
    },
    jobs: {
      async enqueue(handlerFunctionId, payload, opts) {
        return ctxCall(invocationId, correlationId, 'jobs.enqueue', [
          String(handlerFunctionId),
          payload ?? null,
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
    },
    workflows: {
      async start(workflowId, input, opts) {
        return ctxCall(invocationId, correlationId, 'workflows.start', [
          String(workflowId),
          input ?? null,
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
    },
    storage: {
      async put(data, opts) {
        return ctxCall(invocationId, correlationId, 'storage.put', [
          {
            bytesBase64: toBase64(data),
            ...(opts && typeof opts === 'object' ? opts : {}),
          },
        ]);
      },
      async stat(fileId) {
        return ctxCall(invocationId, correlationId, 'storage.stat', [String(fileId)]);
      },
      async createDownloadRef(fileId, opts) {
        return ctxCall(invocationId, correlationId, 'storage.createDownloadRef', [
          String(fileId),
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
      async readByRef(ref) {
        return ctxCall(invocationId, correlationId, 'storage.readByRef', [String(ref)]);
      },
      async delete(fileId) {
        return ctxCall(invocationId, correlationId, 'storage.delete', [String(fileId)]);
      },
    },
    cache: {
      async get(key) {
        return ctxCall(invocationId, correlationId, 'cache.get', [String(key)]);
      },
      async set(key, value, opts) {
        return ctxCall(invocationId, correlationId, 'cache.set', [
          String(key),
          value ?? null,
          opts && typeof opts === 'object' ? opts : {},
        ]);
      },
      async delete(key) {
        return ctxCall(invocationId, correlationId, 'cache.delete', [String(key)]);
      },
    },
    notifications: {
      async enqueue(input) {
        return ctxCall(invocationId, correlationId, 'notifications.enqueue', [
          input && typeof input === 'object' ? input : {},
        ]);
      },
    },
    realtime: {
      async publish(channel, payload) {
        return ctxCall(invocationId, correlationId, 'realtime.publish', [
          String(channel),
          payload ?? null,
        ]);
      },
    },
    email: {
      async send(input) {
        return ctxCall(invocationId, correlationId, 'email.send', [
          input && typeof input === 'object' ? input : {},
        ]);
      },
    },
    ai: {
      async generate(input) {
        return ctxCall(invocationId, correlationId, 'ai.generate', [
          input && typeof input === 'object' ? input : {},
        ]);
      },
    },
    http: {
      async request(input) {
        return ctxCall(invocationId, correlationId, 'http.request', [
          input && typeof input === 'object' ? input : {},
        ]);
      },
    },
    connections: {
      async get(connectionId) {
        return ctxCall(invocationId, correlationId, 'connections.get', [String(connectionId)]);
      },
    },
    db(alias, schemaRef) {
      const a = String(alias);
      const s = String(schemaRef);
      return {
        async execute(query) {
          return ctxCall(invocationId, correlationId, 'db.execute', [a, s, query ?? null]);
        },
        table(tableId) {
          const tid = String(tableId);
          return {
            findById: (id, opts) =>
              ctxCall(invocationId, correlationId, 'db.execute', [
                a,
                s,
                { op: 'findById', table: tid, id, ...(opts ?? {}) },
              ]),
            findMany: (opts) =>
              ctxCall(invocationId, correlationId, 'db.execute', [
                a,
                s,
                { op: 'findMany', table: tid, ...(opts ?? {}) },
              ]),
            create: (data) =>
              ctxCall(invocationId, correlationId, 'db.execute', [
                a,
                s,
                { op: 'create', table: tid, data },
              ]),
            update: (id, patch, opts) =>
              ctxCall(invocationId, correlationId, 'db.execute', [
                a,
                s,
                // The query AST names the write payload `data` for update (there is no `patch` key).
                { op: 'update', table: tid, id, data: patch, ...(opts ?? {}) },
              ]),
            delete: (id, opts) =>
              ctxCall(invocationId, correlationId, 'db.execute', [
                a,
                s,
                { op: 'delete', table: tid, id, ...(opts ?? {}) },
              ]),
            count: (opts) =>
              ctxCall(invocationId, correlationId, 'db.execute', [
                a,
                s,
                { op: 'count', table: tid, ...(opts ?? {}) },
              ]),
          };
        },
      };
    },
  };
}

function resolveHandlers(mod) {
  if (mod && typeof mod === 'object') {
    if (mod.handlers && typeof mod.handlers === 'object') return mod.handlers;
    if (mod.default?.handlers && typeof mod.default.handlers === 'object') {
      return mod.default.handlers;
    }
    // Collect FunctionDefinition-shaped exports
    const fromDefs = {};
    for (const value of Object.values(mod)) {
      if (
        value &&
        typeof value === 'object' &&
        value.__brand === 'FunctionDefinition' &&
        typeof value.id === 'string' &&
        typeof value.handler === 'function'
      ) {
        fromDefs[value.id] = value.handler;
      }
    }
    if (Object.keys(fromDefs).length > 0) return fromDefs;
  }
  return {};
}

function resolveHttpRoutes(mod) {
  if (mod && typeof mod === 'object') {
    if (mod.httpRoutes && typeof mod.httpRoutes === 'object') return mod.httpRoutes;
    if (mod.default?.httpRoutes && typeof mod.default.httpRoutes === 'object') {
      return mod.default.httpRoutes;
    }
  }
  return {};
}

const HTTP_ENVELOPE_KEYS = new Set(['status', 'headers', 'body']);

/** `{ status?, headers?, body? }` (at least one key, nothing else) is a response envelope. */
function isHttpEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every((k) => HTTP_ENVELOPE_KEYS.has(k))) return false;
  if (
    'status' in value &&
    !(Number.isInteger(value.status) && value.status >= 100 && value.status <= 599)
  ) {
    return false;
  }
  if (
    'headers' in value &&
    (value.headers === null || typeof value.headers !== 'object' || Array.isArray(value.headers))
  ) {
    return false;
  }
  return true;
}

function lowerHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
  }
  return out;
}

/** Normalize a handler result to `{ status, headers, body? }` (JSON only; the runner re-validates). */
async function normalizeHttpResult(result) {
  if (typeof Response !== 'undefined' && result instanceof Response) {
    const headers = {};
    result.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const text = await result.text();
    const out = { status: result.status, headers };
    if (text.length > 0) {
      if ((headers['content-type'] ?? '').toLowerCase().includes('json')) {
        try {
          out.body = JSON.parse(text);
        } catch {
          out.body = text;
        }
      } else {
        out.body = text;
      }
    }
    return out;
  }
  if (result === undefined) return { status: 204, headers: {} };
  if (isHttpEnvelope(result)) {
    const out = { status: result.status ?? 200, headers: lowerHeaders(result.headers) };
    if (result.body !== undefined) out.body = JSON.parse(JSON.stringify(result.body));
    return out;
  }
  return { status: 200, headers: {}, body: JSON.parse(JSON.stringify(result)) };
}

function looksLikeDefinedView(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    typeof value.version === 'string' &&
    typeof value.render === 'function' &&
    value.actions instanceof Map &&
    value.actionIds instanceof Set &&
    value.initialState !== null &&
    typeof value.initialState === 'object'
  );
}

function resolveViews(mod) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!mod || typeof mod !== 'object') return out;
  const bag = mod.views ?? mod.default?.views;
  if (bag && typeof bag === 'object') {
    for (const [k, v] of Object.entries(bag)) {
      if (looksLikeDefinedView(v)) out[k] = v;
    }
  }
  for (const value of Object.values(mod)) {
    if (looksLikeDefinedView(value) && typeof value.id === 'string') {
      out[value.id] = value;
    }
  }
  return out;
}

function resolveCreateViewSession(mod) {
  if (!mod || typeof mod !== 'object') return undefined;
  if (typeof mod.createViewSession === 'function') return mod.createViewSession;
  if (typeof mod.default?.createViewSession === 'function') return mod.default.createViewSession;
  return undefined;
}

function serializeEffects(effects) {
  if (!Array.isArray(effects)) return [];
  try {
    return JSON.parse(JSON.stringify(effects));
  } catch {
    return [];
  }
}

function sessionResultToJson(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.type === 'render') {
    return {
      type: 'render',
      correlationId: result.correlationId,
      tree: result.tree,
      stateVersion: result.stateVersion,
      effects: serializeEffects(result.effects),
    };
  }
  if (result.type === 'patch') {
    return {
      type: 'patch',
      correlationId: result.correlationId,
      patch: result.patch,
      stateVersion: result.stateVersion,
      effects: serializeEffects(result.effects),
      replayed: result.replayed === true,
    };
  }
  if (result.type === 'resync') {
    return {
      type: 'resync',
      correlationId: result.correlationId,
      tree: result.tree,
      stateVersion: result.stateVersion,
      reason: result.reason,
    };
  }
  if (result.type === 'error') {
    const err = result.error;
    return {
      type: 'error',
      correlationId: result.correlationId,
      error: wireError(
        err?.code ?? 'INTERNAL',
        typeof err?.message === 'string' ? err.message.slice(0, 500) : 'Session error',
        err?.retryable === true,
        result.correlationId,
      ),
      ...(result.stateVersion !== undefined ? { stateVersion: result.stateVersion } : {}),
    };
  }
  return null;
}

async function main() {
  // Worker-like surface notes: fetch is left as-is (may be present on Node 24); do not polyfill
  // Node-only APIs. crypto / TextEncoder / structuredClone are provided by the runtime.
  if (typeof globalThis.TextEncoder === 'undefined') {
    const { TextEncoder, TextDecoder } = await import('node:util');
    globalThis.TextEncoder = TextEncoder;
    globalThis.TextDecoder = TextDecoder;
  }

  const artifactBackend = process.argv[2];
  if (typeof artifactBackend !== 'string' || artifactBackend.length === 0) {
    send({ v: 1, type: 'fatal', detail: 'missing backend path argv' });
    process.exit(2);
  }

  let handlers;
  let httpRoutes;
  let views;
  let createViewSession;
  /** @type {Map<string, unknown>} */
  const uiSessions = new Map();
  try {
    const mod = await import(pathToFileURL(artifactBackend).href);
    handlers = resolveHandlers(mod);
    httpRoutes = resolveHttpRoutes(mod);
    views = resolveViews(mod);
    createViewSession = resolveCreateViewSession(mod);
  } catch (err) {
    send({
      v: 1,
      type: 'fatal',
      detail: err instanceof Error ? err.message.slice(0, 500) : 'import failed',
    });
    process.exit(3);
  }

  process.on('message', async (raw) => {
    let msg;
    try {
      const size = Buffer.byteLength(JSON.stringify(raw), 'utf8');
      if (size > MAX_IPC_BYTES) {
        send({ v: 1, type: 'fatal', detail: 'incoming IPC too large' });
        return;
      }
      msg = raw;
    } catch {
      return;
    }
    if (!msg || msg.v !== 1 || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') {
      send({ v: 1, type: 'pong' });
      return;
    }
    if (msg.type === 'shutdown') {
      process.exit(0);
      return;
    }
    if (msg.type === 'cancel' && typeof msg.id === 'string') {
      const ac = inFlight.get(msg.id);
      ac?.abort();
      return;
    }
    if (msg.type === 'ctx_result' && typeof msg.id === 'string') {
      const pending = pendingCtx.get(msg.id);
      if (!pending) return;
      pendingCtx.delete(msg.id);
      if (msg.ok) pending.resolve(msg.value);
      else pending.reject(platformErrorFromWire(msg.error));
      return;
    }
    if (msg.type === 'ui_mount') {
      const id = msg.id;
      const sessionId = msg.sessionId;
      const viewId = msg.viewId;
      const correlationId = msg.correlationId;
      if (typeof id !== 'string' || typeof sessionId !== 'string' || typeof viewId !== 'string') {
        return;
      }
      try {
        // Protocol UI only. React-guest apps (default) never mount here — they use the guest iframe.
        if (typeof createViewSession !== 'function') {
          throw platformErrorFromWire(
            wireError(
              'CAPABILITY_UNAVAILABLE',
              'Protocol UI mount requires createViewSession (opt-in @meitheal/ui). ' +
                'React-guest apps use routes/slots and do not need it.',
              false,
              correlationId,
            ),
          );
        }
        const view = views[viewId];
        if (!looksLikeDefinedView(view)) {
          throw platformErrorFromWire(
            wireError('NOT_FOUND', `View not found: ${viewId}`, false, correlationId),
          );
        }
        if (uiSessions.has(sessionId)) {
          throw platformErrorFromWire(
            wireError('CONFLICT', 'UI session already exists in child', false, correlationId),
          );
        }
        const pin = msg.pin;
        if (!pin || typeof pin.artifactDigest !== 'string' || typeof pin.releaseId !== 'string') {
          throw platformErrorFromWire(
            wireError('INVALID_REQUEST', 'Missing UI session pin', false, correlationId),
          );
        }
        const session = createViewSession(view, {
          sessionId,
          pinned: {
            artifactDigest: pin.artifactDigest,
            releaseId: pin.releaseId,
          },
          ...(typeof msg.ttlMs === 'number' ? { ttlMs: msg.ttlMs } : {}),
          // Interface page implementations get the runner-validated context; plain JSON only.
          ...(msg.params !== null && typeof msg.params === 'object' && !Array.isArray(msg.params)
            ? { context: msg.params }
            : {}),
        });
        const mounted = session.mount(
          typeof correlationId === 'string' ? correlationId : `cor_${Date.now()}`,
        );
        const json = sessionResultToJson(mounted);
        if (!json || json.type === 'error') {
          send({
            v: 1,
            type: 'ui_result',
            id,
            correlationId,
            ok: false,
            error: json?.error ?? wireError('INTERNAL', 'UI mount failed', false, correlationId),
          });
          return;
        }
        uiSessions.set(sessionId, session);
        send({
          v: 1,
          type: 'ui_result',
          id,
          correlationId,
          ok: true,
          result: json,
        });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : 'INTERNAL';
        const message = err instanceof Error ? err.message.slice(0, 500) : 'UI mount failed';
        send({
          v: 1,
          type: 'ui_result',
          id,
          correlationId,
          ok: false,
          error: wireError(
            typeof code === 'string' ? code : 'INTERNAL',
            message,
            false,
            correlationId,
          ),
        });
      }
      return;
    }

    if (msg.type === 'ui_action') {
      const id = msg.id;
      const sessionId = msg.sessionId;
      const correlationId = msg.correlationId;
      if (typeof id !== 'string' || typeof sessionId !== 'string') return;
      try {
        const session = uiSessions.get(sessionId);
        if (!session) {
          send({
            v: 1,
            type: 'ui_result',
            id,
            correlationId,
            ok: false,
            error: wireError('NOT_FOUND', 'UI session not found', false, correlationId),
          });
          return;
        }
        const event = msg.event;
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
          send({
            v: 1,
            type: 'ui_result',
            id,
            correlationId,
            ok: false,
            error: wireError('VALIDATION_FAILED', 'Malformed UI event', false, correlationId),
          });
          return;
        }
        let result;
        if (event.type === 'action') {
          result = session.dispatch({
            correlationId: event.correlationId,
            actionId: event.actionId,
            ...(event.args !== undefined ? { args: event.args } : {}),
            ...(event.formState !== undefined ? { formState: event.formState } : {}),
            stateVersion: event.stateVersion,
          });
        } else if (event.type === 'inputChange') {
          result = session.inputChange({
            correlationId: event.correlationId,
            nodeId: event.nodeId,
            name: event.name,
            value: event.value,
            stateVersion: event.stateVersion,
          });
        } else {
          send({
            v: 1,
            type: 'ui_result',
            id,
            correlationId,
            ok: false,
            error: wireError(
              'VALIDATION_FAILED',
              'Unsupported UI event type',
              false,
              correlationId,
            ),
          });
          return;
        }
        const json = sessionResultToJson(result);
        if (!json) {
          send({
            v: 1,
            type: 'ui_result',
            id,
            correlationId,
            ok: false,
            error: wireError('INTERNAL', 'UI action produced no result', false, correlationId),
          });
          return;
        }
        if (json.type === 'error') {
          send({
            v: 1,
            type: 'ui_result',
            id,
            correlationId,
            ok: true,
            result: json,
          });
          return;
        }
        send({
          v: 1,
          type: 'ui_result',
          id,
          correlationId,
          ok: true,
          result: json,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 500) : 'UI action failed';
        send({
          v: 1,
          type: 'ui_result',
          id,
          correlationId,
          ok: false,
          error: wireError('INTERNAL', message, false, correlationId),
        });
      }
      return;
    }

    if (msg.type === 'ui_unmount') {
      const id = msg.id;
      const sessionId = msg.sessionId;
      const correlationId = msg.correlationId;
      if (typeof id !== 'string' || typeof sessionId !== 'string') return;
      try {
        const session = uiSessions.get(sessionId);
        if (session && typeof session.unmount === 'function') {
          session.unmount(typeof correlationId === 'string' ? correlationId : `cor_${Date.now()}`);
        }
        uiSessions.delete(sessionId);
        send({
          v: 1,
          type: 'ui_result',
          id,
          correlationId,
          ok: true,
          result: { type: 'unmounted', sessionId },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 500) : 'UI unmount failed';
        send({
          v: 1,
          type: 'ui_result',
          id,
          correlationId,
          ok: false,
          error: wireError('INTERNAL', message, false, correlationId),
        });
      }
      return;
    }

    if (msg.type === 'http_invoke') {
      const id = msg.id;
      const invocationId = msg.invocationId;
      const correlationId = msg.correlationId;
      const http = msg.http;
      if (
        typeof id !== 'string' ||
        typeof invocationId !== 'string' ||
        !http ||
        typeof http.routeKey !== 'string'
      ) {
        return;
      }
      const handler = Object.hasOwn(httpRoutes, http.routeKey)
        ? httpRoutes[http.routeKey]
        : undefined;
      if (typeof handler !== 'function') {
        send({
          v: 1,
          type: 'invoke_result',
          id,
          correlationId,
          ok: false,
          error: wireError('NOT_FOUND', 'HTTP route handler not found', false, correlationId),
        });
        return;
      }
      const ac = new AbortController();
      inFlight.set(id, ac);
      const ctx = buildCtx(invocationId, correlationId, msg.auth);
      try {
        const request = Object.freeze({
          method: String(http.method),
          path: String(http.path),
          params: http.params ?? {},
          query: http.query ?? {},
          headers: http.headers ?? {},
          body: http.body ?? null,
        });
        const result = await handler(ctx, request);
        if (ac.signal.aborted) throw platformErrorFromWire(wireError('CANCELLED', 'Cancelled'));
        let normalized;
        try {
          normalized = await normalizeHttpResult(result);
        } catch {
          throw platformErrorFromWire(
            wireError('INTERNAL', 'Handler returned a non-JSON response', false, correlationId),
          );
        }
        send({
          v: 1,
          type: 'invoke_result',
          id,
          correlationId,
          ok: true,
          output: normalized,
        });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : 'INTERNAL';
        const message = err instanceof Error ? err.message.slice(0, 500) : 'Handler failed';
        const known = new Set([
          'INVALID_REQUEST',
          'VALIDATION_FAILED',
          'UNAUTHENTICATED',
          'PERMISSION_DENIED',
          'NOT_FOUND',
          'CONFLICT',
          'CAPABILITY_UNAVAILABLE',
          'DEADLINE_EXCEEDED',
          'CANCELLED',
          'RESOURCE_EXHAUSTED',
        ]);
        const safeCode = known.has(code) ? code : 'INTERNAL';
        send({
          v: 1,
          type: 'invoke_result',
          id,
          correlationId,
          ok: false,
          error: wireError(
            safeCode,
            safeCode === 'INTERNAL' ? 'Internal error' : message,
            false,
            correlationId,
          ),
        });
      } finally {
        inFlight.delete(id);
      }
      return;
    }

    if (msg.type === 'invoke') {
      const id = msg.id;
      const functionId = msg.functionId;
      const invocationId = msg.invocationId;
      const correlationId = msg.correlationId;
      if (
        typeof id !== 'string' ||
        typeof functionId !== 'string' ||
        typeof invocationId !== 'string'
      ) {
        return;
      }
      const handler = handlers[functionId];
      if (typeof handler !== 'function') {
        send({
          v: 1,
          type: 'invoke_result',
          id,
          correlationId,
          ok: false,
          error: wireError('NOT_FOUND', `Handler not found: ${functionId}`, false, correlationId),
        });
        return;
      }
      const ac = new AbortController();
      inFlight.set(id, ac);
      const ctx = buildCtx(invocationId, correlationId, msg.auth);
      try {
        if (ac.signal.aborted) throw platformErrorFromWire(wireError('CANCELLED', 'Cancelled'));
        const output = await handler(ctx, msg.input);
        if (ac.signal.aborted) throw platformErrorFromWire(wireError('CANCELLED', 'Cancelled'));
        let json;
        try {
          json = JSON.parse(JSON.stringify(output));
        } catch {
          throw platformErrorFromWire(
            wireError('INTERNAL', 'Handler returned non-JSON output', false, correlationId),
          );
        }
        send({
          v: 1,
          type: 'invoke_result',
          id,
          correlationId,
          ok: true,
          output: json,
        });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : 'INTERNAL';
        const message = err instanceof Error ? err.message.slice(0, 500) : 'Handler failed';
        const known = new Set([
          'INVALID_REQUEST',
          'VALIDATION_FAILED',
          'UNAUTHENTICATED',
          'PERMISSION_DENIED',
          'NOT_FOUND',
          'CONFLICT',
          'UNSUPPORTED_PROTOCOL',
          'CAPABILITY_UNAVAILABLE',
          'DEADLINE_EXCEEDED',
          'CANCELLED',
          'RESOURCE_EXHAUSTED',
          'INTERNAL',
        ]);
        const safeCode = known.has(code) ? code : 'INTERNAL';
        send({
          v: 1,
          type: 'invoke_result',
          id,
          correlationId,
          ok: false,
          error: wireError(
            safeCode,
            safeCode === 'INTERNAL' ? 'Internal error' : message,
            false,
            correlationId,
          ),
        });
      } finally {
        inFlight.delete(id);
      }
    }
  });

  send({ v: 1, type: 'ready' });
}

main().catch((err) => {
  send({
    v: 1,
    type: 'fatal',
    detail: err instanceof Error ? err.message.slice(0, 500) : 'host boot failed',
  });
  process.exit(1);
});
