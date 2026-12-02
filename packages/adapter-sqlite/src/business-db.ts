import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { openDatabase } from './driver.js';
import { getLogicalDatabase, logicalDatabasePath, type LogicalDatabase } from './databases.js';
import type { Clock } from './identity.js';
import { AsyncMutex } from './mutex.js';
import {
  assertBindParams,
  assertSingleParameterizedStatement,
  DEFAULT_MAX_SQL_LENGTH,
  quoteIdentifier,
} from './sql-guard.js';
import {
  claimOutbox,
  ensureBusinessDbMeta,
  insertOutboxEvent,
  markDispatched,
  type OutboxRow,
} from './outbox.js';

export { quoteIdentifier };

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export interface BusinessDbLimits {
  maxStatementLength?: number;
  maxStatementsPerTransaction?: number;
  defaultTransactionTimeoutMs?: number;
  busyTimeoutMs?: number;
}

export interface BusinessDatabaseManagerOptions {
  controlDb: DatabaseSync;
  databasesDir: string;
  clock?: Clock;
  limits?: BusinessDbLimits;
}

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface TransactionOptions {
  maxStatements?: number;
  timeoutMs?: number;
}

export interface TransactionContext {
  run(sql: string, params?: readonly unknown[]): RunResult;
  all(sql: string, params?: readonly unknown[]): Record<string, unknown>[];
  get(sql: string, params?: readonly unknown[]): Record<string, unknown> | undefined;
  /**
   * Enqueue an outbox event in the SAME transaction as surrounding business writes.
   * Rollback removes the outbox row together with the business changes.
   */
  enqueueOutbox(eventType: string, payload: unknown): { id: string; seq: number };
}

/**
 * Parameterized ops that run while the caller already holds the per-database write mutex
 * (see {@link BusinessDatabaseManager.withWriteLock}). Do not retain across the lock boundary.
 */
export interface ExclusiveDbOps {
  run(sql: string, params?: readonly unknown[]): RunResult;
  all(sql: string, params?: readonly unknown[]): Record<string, unknown>[];
  get(sql: string, params?: readonly unknown[]): Record<string, unknown> | undefined;
  /** Trusted multi-statement DDL/PRAGMA for migration expand/contract only. */
  exec(sql: string): void;
}

interface OpenEntry {
  logical: LogicalDatabase;
  db: DatabaseSync;
  path: string;
  mutex: AsyncMutex;
}

function mapSqliteError(error: unknown): never {
  if (error instanceof PlatformError) throw error;
  const err = error as { code?: string; errcode?: number; message?: string };
  const busy =
    (err.code === 'ERR_SQLITE_ERROR' && err.errcode === 5) ||
    (typeof err.message === 'string' && /database is locked|SQLITE_BUSY/i.test(err.message));
  if (busy) {
    throw new PlatformError(
      'RESOURCE_EXHAUSTED',
      'SQLite database is busy (writer contention or lock held)',
      { retryable: true, cause: error, details: { sqlite: 'SQLITE_BUSY' } },
    );
  }
  throw new PlatformError('INTERNAL', 'SQLite operation failed', { cause: error });
}

function prepareStatement(db: DatabaseSync, sql: string, maxLength: number) {
  assertSingleParameterizedStatement(sql, maxLength);
  try {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    return stmt;
  } catch (error) {
    mapSqliteError(error);
  }
}

/**
 * Trusted gateway over business SQLite files.
 *
 * Connection handles (`DatabaseSync`) are NEVER returned to callers outside this package.
 * All access goes through parameterized `run` / `all` / `get` / `transaction`.
 *
 * Writer serialization: one `AsyncMutex` per logical database (see `mutex.ts`).
 */
export class BusinessDatabaseManager {
  readonly #controlDb: DatabaseSync;
  readonly #databasesDir: string;
  readonly #clock: Clock;
  readonly #limits: Required<BusinessDbLimits>;
  readonly #open = new Map<string, OpenEntry>();
  #closed = false;

  constructor(options: BusinessDatabaseManagerOptions) {
    this.#controlDb = options.controlDb;
    this.#databasesDir = options.databasesDir;
    this.#clock = options.clock ?? systemClock;
    this.#limits = {
      maxStatementLength: options.limits?.maxStatementLength ?? DEFAULT_MAX_SQL_LENGTH,
      maxStatementsPerTransaction: options.limits?.maxStatementsPerTransaction ?? 1_000,
      defaultTransactionTimeoutMs: options.limits?.defaultTransactionTimeoutMs ?? 30_000,
      busyTimeoutMs: options.limits?.busyTimeoutMs ?? 5_000,
    };
    mkdirSync(this.#databasesDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.#databasesDir, 0o700);
    } catch {
      /* best-effort */
    }
  }

  #resolveLogical(aliasOrId: string): LogicalDatabase {
    const logical = getLogicalDatabase(this.#controlDb, aliasOrId);
    if (!logical) throw new PlatformError('NOT_FOUND', 'Unknown logical database');
    if (logical.status === 'retired') {
      throw new PlatformError('CONFLICT', 'Logical database is retired', {
        details: { id: logical.id },
      });
    }
    return logical;
  }

  #getOrOpen(aliasOrId: string): OpenEntry {
    if (this.#closed) throw new PlatformError('INVALID_REQUEST', 'Manager is closed');
    const logical = this.#resolveLogical(aliasOrId);
    const existing = this.#open.get(logical.id);
    if (existing) return existing;
    const filePath = logicalDatabasePath(this.#databasesDir, logical);
    const db = openDatabase(filePath, { busyTimeoutMs: this.#limits.busyTimeoutMs });
    try {
      ensureBusinessDbMeta(db);
    } catch (error) {
      db.close();
      throw error;
    }
    const entry: OpenEntry = {
      logical,
      db,
      path: filePath,
      mutex: new AsyncMutex(),
    };
    this.#open.set(logical.id, entry);
    return entry;
  }

  /** Open (or return cached) connection for a logical database. Does not return the handle. */
  open(aliasOrId: string): { id: string; alias: string; path: string } {
    if (this.#closed) {
      throw new PlatformError('INVALID_REQUEST', 'Manager is closed');
    }
    const entry = this.#getOrOpen(aliasOrId);
    return { id: entry.logical.id, alias: entry.logical.alias, path: entry.path };
  }

  async run(aliasOrId: string, sql: string, params: readonly unknown[] = []): Promise<RunResult> {
    const entry = this.#getOrOpen(aliasOrId);
    return entry.mutex.runExclusive(() => {
      assertBindParams(params);
      const stmt = prepareStatement(entry.db, sql, this.#limits.maxStatementLength);
      try {
        const result = stmt.run(...params);
        return {
          changes: Number(result.changes),
          lastInsertRowid: result.lastInsertRowid as number | bigint,
        };
      } catch (error) {
        mapSqliteError(error);
      }
    });
  }

  async all(
    aliasOrId: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    const entry = this.#getOrOpen(aliasOrId);
    return entry.mutex.runExclusive(() => {
      assertBindParams(params);
      const stmt = prepareStatement(entry.db, sql, this.#limits.maxStatementLength);
      try {
        return stmt.all(...params) as Record<string, unknown>[];
      } catch (error) {
        mapSqliteError(error);
      }
    });
  }

  async get(
    aliasOrId: string,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<Record<string, unknown> | undefined> {
    const entry = this.#getOrOpen(aliasOrId);
    return entry.mutex.runExclusive(() => {
      assertBindParams(params);
      const stmt = prepareStatement(entry.db, sql, this.#limits.maxStatementLength);
      try {
        return stmt.get(...params) as Record<string, unknown> | undefined;
      } catch (error) {
        mapSqliteError(error);
      }
    });
  }

  async transaction<T>(
    aliasOrId: string,
    fn: (tx: TransactionContext) => Promise<T> | T,
    options: TransactionOptions = {},
  ): Promise<T> {
    const entry = this.#getOrOpen(aliasOrId);
    const maxStatements = options.maxStatements ?? this.#limits.maxStatementsPerTransaction;
    const timeoutMs = options.timeoutMs ?? this.#limits.defaultTransactionTimeoutMs;
    if (!Number.isInteger(maxStatements) || maxStatements < 1) {
      throw new PlatformError('INVALID_REQUEST', 'maxStatements must be a positive integer');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new PlatformError('INVALID_REQUEST', 'timeoutMs must be a positive integer');
    }

    return entry.mutex.runExclusive(async () => {
      const deadline = Date.now() + timeoutMs;
      let statements = 0;
      const bump = (): void => {
        if (Date.now() > deadline) {
          throw new PlatformError('DEADLINE_EXCEEDED', 'Transaction exceeded wall-clock timeout', {
            retryable: true,
          });
        }
        statements += 1;
        if (statements > maxStatements) {
          throw new PlatformError('RESOURCE_EXHAUSTED', 'Transaction exceeded maxStatements', {
            retryable: false,
            details: { maxStatements },
          });
        }
      };

      const execSql = <R>(
        kind: 'run' | 'all' | 'get',
        sql: string,
        params: readonly unknown[],
      ): R => {
        bump();
        assertBindParams(params);
        const stmt = prepareStatement(entry.db, sql, this.#limits.maxStatementLength);
        try {
          if (kind === 'run') {
            const result = stmt.run(...params);
            return {
              changes: Number(result.changes),
              lastInsertRowid: result.lastInsertRowid as number | bigint,
            } as R;
          }
          if (kind === 'all') return stmt.all(...params) as R;
          return stmt.get(...params) as R;
        } catch (error) {
          mapSqliteError(error);
        }
      };

      const tx: TransactionContext = {
        run: (sql, params = []) => execSql('run', sql, params),
        all: (sql, params = []) => execSql('all', sql, params),
        get: (sql, params = []) => execSql('get', sql, params),
        enqueueOutbox: (eventType, payload) => {
          bump();
          try {
            return insertOutboxEvent(entry.db, {
              eventType,
              payload,
              createdAt: iso(this.#clock.now()),
            });
          } catch (error) {
            mapSqliteError(error);
          }
        },
      };

      try {
        try {
          entry.db.exec('BEGIN IMMEDIATE');
        } catch (error) {
          mapSqliteError(error);
        }
        const result = await fn(tx);
        if (Date.now() > deadline) {
          throw new PlatformError('DEADLINE_EXCEEDED', 'Transaction exceeded wall-clock timeout', {
            retryable: true,
          });
        }
        entry.db.exec('COMMIT');
        return result;
      } catch (error) {
        if (entry.db.isTransaction) {
          try {
            entry.db.exec('ROLLBACK');
          } catch {
            /* ignore rollback errors */
          }
        }
        if (error instanceof PlatformError) throw error;
        mapSqliteError(error);
      }
    });
  }

  /**
   * Run `fn` while holding every open (and optionally listed) database writer mutex.
   * Used by workspace backup to quiesce writers.
   */
  async withWritersQuiesced<T>(
    fn: () => Promise<T> | T,
    aliasOrIds: readonly string[] = [],
  ): Promise<T> {
    for (const a of aliasOrIds) this.#getOrOpen(a);
    const entries = [...this.#open.values()];
    const run = async (index: number): Promise<T> => {
      if (index >= entries.length) return await fn();
      const entry = entries[index]!;
      return entry.mutex.runExclusive(() => run(index + 1));
    };
    return run(0);
  }

  /**
   * Hold one database's writer mutex and expose parameterized ops that do NOT re-enter the mutex.
   * Concurrent gateway callers wait on the FIFO mutex (they do not fail unless their own
   * timeout / SQLITE_BUSY fires). Used by the data-migration engine for the
   * backfill→validate→activate window.
   */
  async withWriteLock<T>(
    aliasOrId: string,
    fn: (ops: ExclusiveDbOps) => Promise<T> | T,
  ): Promise<T> {
    const entry = this.#getOrOpen(aliasOrId);
    return entry.mutex.runExclusive(async () => {
      const execSql = <R>(
        kind: 'run' | 'all' | 'get',
        sql: string,
        params: readonly unknown[],
      ): R => {
        assertBindParams(params);
        const stmt = prepareStatement(entry.db, sql, this.#limits.maxStatementLength);
        try {
          if (kind === 'run') {
            const result = stmt.run(...params);
            return {
              changes: Number(result.changes),
              lastInsertRowid: result.lastInsertRowid as number | bigint,
            } as R;
          }
          if (kind === 'all') return stmt.all(...params) as R;
          return stmt.get(...params) as R;
        } catch (error) {
          mapSqliteError(error);
        }
      };
      const ops: ExclusiveDbOps = {
        run: (sql, params = []) => execSql('run', sql, params),
        all: (sql, params = []) => execSql('all', sql, params),
        get: (sql, params = []) => execSql('get', sql, params),
        exec: (sql) => {
          try {
            entry.db.exec(sql);
          } catch (error) {
            mapSqliteError(error);
          }
        },
      };
      return await fn(ops);
    });
  }

  /**
   * Package-internal: invoke `fn` with the live connection for online backup.
   * Callers must not retain or return the `DatabaseSync` handle.
   *
   * When `alreadyQuiesced` is true, the caller must already hold this database's writer
   * mutex (e.g. via `withWritersQuiesced`); the mutex is not acquired again (non-reentrant).
   */
  async withConnectionForBackup<T>(
    aliasOrId: string,
    fn: (db: DatabaseSync, filePath: string) => Promise<T> | T,
    alreadyQuiesced = false,
  ): Promise<T> {
    const entry = this.#getOrOpen(aliasOrId);
    if (alreadyQuiesced) return await fn(entry.db, entry.path);
    return entry.mutex.runExclusive(() => fn(entry.db, entry.path));
  }

  /** Path of an opened (or openable) logical database file. */
  resolvePath(aliasOrId: string): string {
    const logical = this.#resolveLogical(aliasOrId);
    return join(this.#databasesDir, logical.filename);
  }

  listOpen(): ReadonlyArray<{ id: string; alias: string }> {
    return [...this.#open.values()].map((e) => ({
      id: e.logical.id,
      alias: e.logical.alias,
    }));
  }

  async close(aliasOrId: string): Promise<void> {
    const logical = getLogicalDatabase(this.#controlDb, aliasOrId);
    if (!logical) return;
    const entry = this.#open.get(logical.id);
    if (!entry) return;
    await entry.mutex.runExclusive(() => {
      entry.db.close();
      this.#open.delete(logical.id);
    });
  }

  async closeAll(): Promise<void> {
    const ids = [...this.#open.keys()];
    for (const id of ids) {
      await this.close(id);
    }
    this.#closed = true;
  }

  /** Outbox helpers that go through the writer mutex (for workers). */
  async claimOutbox(aliasOrId: string, limit: number): Promise<OutboxRow[]> {
    const entry = this.#getOrOpen(aliasOrId);
    return entry.mutex.runExclusive(() => claimOutbox(entry.db, limit));
  }

  async markDispatched(aliasOrId: string, ids: readonly string[]): Promise<number> {
    const entry = this.#getOrOpen(aliasOrId);
    return entry.mutex.runExclusive(() => markDispatched(entry.db, ids, iso(this.#clock.now())));
  }
}

/** Runtime assertion used by tests: a value is not a DatabaseSync handle. */
export function assertNotDatabaseSync(value: unknown): void {
  if (value instanceof DatabaseSync) {
    throw new PlatformError('INTERNAL', 'DatabaseSync handle must not escape the adapter boundary');
  }
}
