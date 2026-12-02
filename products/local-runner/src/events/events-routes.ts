/**
 * Admin HTTP routes for events / jobs / schedules (CLI channel).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, isJsonValue } from '@meitheal/contracts';
import { nextFireAfter } from './events-cron.js';
import type { EventsService } from './events-service.js';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { errorBody, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

const MAX_BODY = 256 * 1024;

export interface EventsRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

export interface EventsRoutesOptions {
  readonly db: DatabaseSync;
  readonly auth: AuthRoutes;
  readonly events: EventsService;
  readonly logger: Logger;
  readonly resolveInstallation?: (
    appId: string,
  ) => { installationId: string; appId: string; version: string } | undefined;
}

export function createEventsRoutes(options: EventsRoutesOptions): EventsRoutes {
  return {
    async handle(req, res, url) {
      try {
        if (
          !url.pathname.startsWith('/_admin/events') &&
          !url.pathname.startsWith('/_admin/jobs') &&
          !url.pathname.startsWith('/_admin/schedules')
        ) {
          return false;
        }
        options.auth.requireAdmin(req);

        if (url.pathname === '/_admin/events' && req.method === 'GET') {
          options.events.contracts.refresh();
          send(res, 200, { ok: true, data: { events: options.events.contracts.list() } });
          return true;
        }
        if (url.pathname === '/_admin/events/publish-test' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as {
            eventType?: string;
            payload?: unknown;
            version?: string;
          };
          if (typeof body.eventType !== 'string') {
            throw new PlatformError('INVALID_REQUEST', 'eventType required');
          }
          const result = options.events.publishTest(
            body.eventType,
            body.payload ?? {},
            typeof body.version === 'string' ? body.version : undefined,
          );
          send(res, 200, { ok: true, data: result });
          return true;
        }
        if (url.pathname === '/_admin/events/deliveries' && req.method === 'GET') {
          const status = url.searchParams.get('status') ?? undefined;
          send(res, 200, {
            ok: true,
            data: {
              deliveries: options.events.store.listDeliveries({
                ...(status
                  ? {
                      status: status as
                        'pending' | 'leased' | 'delivered' | 'dead_lettered' | 'skipped',
                    }
                  : {}),
                limit: 200,
              }),
            },
          });
          return true;
        }
        if (url.pathname === '/_admin/events/dead-letters' && req.method === 'GET') {
          send(res, 200, {
            ok: true,
            data: { deadLetters: options.events.store.listDeadLetters(200) },
          });
          return true;
        }
        if (url.pathname === '/_admin/events/replay' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string') {
            throw new PlatformError('INVALID_REQUEST', 'id required');
          }
          send(res, 200, { ok: true, data: options.events.replayDeadLetter(body.id) });
          return true;
        }

        if (url.pathname === '/_admin/jobs' && req.method === 'GET') {
          send(res, 200, {
            ok: true,
            data: { jobs: options.events.store.listJobs({ limit: 200 }) },
          });
          return true;
        }
        if (url.pathname === '/_admin/jobs/enqueue' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as {
            appId?: string;
            handler?: string;
            payload?: unknown;
            runAt?: string;
            delayMs?: number;
            dedupeKey?: string;
            maxAttempts?: number;
          };
          if (typeof body.appId !== 'string' || typeof body.handler !== 'string') {
            throw new PlatformError('INVALID_REQUEST', 'appId and handler required');
          }
          const inst = options.resolveInstallation?.(body.appId);
          if (!inst) throw new PlatformError('NOT_FOUND', 'App installation not found');
          const result = options.events.enqueueJob({
            installationId: inst.installationId,
            appId: body.appId,
            handlerFunctionId: body.handler,
            payload: body.payload ?? {},
            ...(typeof body.runAt === 'string' ? { runAt: body.runAt } : {}),
            ...(typeof body.delayMs === 'number' ? { delayMs: body.delayMs } : {}),
            ...(typeof body.dedupeKey === 'string' ? { dedupeKey: body.dedupeKey } : {}),
            ...(typeof body.maxAttempts === 'number' ? { maxAttempts: body.maxAttempts } : {}),
          });
          send(res, 200, { ok: true, data: result });
          return true;
        }
        if (url.pathname === '/_admin/jobs/cancel' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string') {
            throw new PlatformError('INVALID_REQUEST', 'id required');
          }
          send(res, 200, { ok: true, data: { job: options.events.store.cancelJob(body.id) } });
          return true;
        }
        if (url.pathname === '/_admin/jobs/retry' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string') {
            throw new PlatformError('INVALID_REQUEST', 'id required');
          }
          send(res, 200, { ok: true, data: { job: options.events.store.retryJob(body.id) } });
          return true;
        }
        if (url.pathname.startsWith('/_admin/jobs/') && req.method === 'GET') {
          const id = url.pathname.slice('/_admin/jobs/'.length);
          if (!id || id.includes('/')) {
            throw new PlatformError('NOT_FOUND', 'Unknown job route');
          }
          const job = options.events.store.getJob(id);
          if (!job) throw new PlatformError('NOT_FOUND', 'Job not found');
          send(res, 200, { ok: true, data: { job } });
          return true;
        }

        if (url.pathname === '/_admin/schedules' && req.method === 'GET') {
          send(res, 200, {
            ok: true,
            data: { schedules: options.events.store.listSchedules({ limit: 200 }) },
          });
          return true;
        }
        if (url.pathname === '/_admin/schedules' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as {
            appId?: string;
            name?: string;
            expression?: string;
            timezone?: string;
            handler?: string;
            payload?: unknown;
            missedFirePolicy?: 'skip' | 'fire-once' | 'catch-up';
            catchUpLimit?: number;
            overlapPolicy?: 'skip' | 'queue';
          };
          if (
            typeof body.appId !== 'string' ||
            typeof body.name !== 'string' ||
            typeof body.expression !== 'string' ||
            typeof body.handler !== 'string'
          ) {
            throw new PlatformError(
              'INVALID_REQUEST',
              'appId, name, expression, and handler are required',
            );
          }
          const inst = options.resolveInstallation?.(body.appId);
          if (!inst) throw new PlatformError('NOT_FOUND', 'App installation not found');
          const result = options.events.createSchedule({
            appId: body.appId,
            installationId: inst.installationId,
            name: body.name,
            expression: body.expression,
            handlerFunctionId: body.handler,
            ...(typeof body.timezone === 'string' ? { timezone: body.timezone } : {}),
            ...(isJsonValue(body.payload) ? { payload: body.payload } : {}),
            ...(body.missedFirePolicy !== undefined
              ? { missedFirePolicy: body.missedFirePolicy }
              : {}),
            ...(body.catchUpLimit !== undefined ? { catchUpLimit: body.catchUpLimit } : {}),
            ...(body.overlapPolicy !== undefined ? { overlapPolicy: body.overlapPolicy } : {}),
          });
          const schedule = options.events.store.getSchedule(result.scheduleId);
          send(res, 200, { ok: true, data: { schedule } });
          return true;
        }
        if (url.pathname === '/_admin/schedules/pause' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string')
            throw new PlatformError('INVALID_REQUEST', 'id required');
          send(res, 200, {
            ok: true,
            data: {
              schedule: options.events.store.updateScheduleStatus(body.id, 'paused'),
            },
          });
          return true;
        }
        if (url.pathname === '/_admin/schedules/resume' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string')
            throw new PlatformError('INVALID_REQUEST', 'id required');
          const existing = options.events.store.getSchedule(body.id);
          if (!existing) throw new PlatformError('NOT_FOUND', 'Schedule not found');
          const next = nextFireAfter(
            { expression: existing.expression, timezone: existing.timezone },
            Date.now(),
            { everyEpochMs: Date.parse(existing.createdAt) },
          );
          options.events.store.updateScheduleNextFire(body.id, new Date(next).toISOString());
          send(res, 200, {
            ok: true,
            data: {
              schedule: options.events.store.updateScheduleStatus(body.id, 'active'),
            },
          });
          return true;
        }
        if (url.pathname === '/_admin/schedules/delete' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string')
            throw new PlatformError('INVALID_REQUEST', 'id required');
          send(res, 200, {
            ok: true,
            data: { schedule: options.events.store.deleteSchedule(body.id) },
          });
          return true;
        }
        if (url.pathname === '/_admin/schedules/fires' && req.method === 'GET') {
          const id = url.searchParams.get('id');
          if (!id) throw new PlatformError('INVALID_REQUEST', 'id query required');
          send(res, 200, { ok: true, data: { fires: options.events.store.listFires(id, 200) } });
          return true;
        }
        if (url.pathname === '/_admin/schedules/run' && req.method === 'POST') {
          const body = (await readJsonBody(req, MAX_BODY)) as { id?: string };
          if (typeof body.id !== 'string') {
            throw new PlatformError('INVALID_REQUEST', 'id required');
          }
          const existing = options.events.store.getSchedule(body.id);
          if (!existing) throw new PlatformError('NOT_FOUND', 'Schedule not found');
          if (existing.status !== 'active') {
            throw new PlatformError('CONFLICT', 'Schedule is not active');
          }
          // Force the next fire to be due immediately; the scheduler tick enqueues the job.
          options.events.store.updateScheduleNextFire(body.id, new Date().toISOString());
          await options.events.tickOnce();
          send(res, 200, {
            ok: true,
            data: { schedule: options.events.store.getSchedule(body.id) },
          });
          return true;
        }

        throw new PlatformError('NOT_FOUND', 'Unknown admin events/jobs/schedules route');
      } catch (err) {
        if (err instanceof PlatformError) {
          sendError(res, err);
          return true;
        }
        options.logger.log('error', 'events.route.error', {
          message: err instanceof Error ? err.message : String(err),
        });
        send(res, 500, errorBody('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
