/**
 * Owner settings for interface composition (control DB). Production path; no in-memory substitute.
 * The set of contributions is never stored here — it always derives from the active release.
 */

import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';

export interface ContributionSettingRow {
  readonly appId: string;
  readonly extensionId: string;
  readonly contributionId: string;
  readonly enabled: boolean;
  readonly order: number | null;
  readonly roles: readonly string[] | null;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface ContributionSettingPatch {
  readonly enabled?: boolean;
  /** `null` clears the override. */
  readonly order?: number | null;
  /** `null` clears the override; `[]` hides the contribution from every role. */
  readonly roles?: readonly string[] | null;
}

export interface ImplementationChoiceRow {
  readonly interfaceId: string;
  readonly appId: string;
  readonly viewId: string;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

const ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_ROLES = 16;

function assertId(value: unknown, label: string, max: number): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new PlatformError('VALIDATION_FAILED', `${label} must be a non-empty string ≤ ${max}`);
  }
}

interface RawSetting {
  app_id: string;
  extension_id: string;
  contribution_id: string;
  enabled: number;
  sort_order: number | null;
  roles_json: string | null;
  updated_by: string;
  updated_at: string;
}

function mapSetting(r: RawSetting): ContributionSettingRow {
  return {
    appId: r.app_id,
    extensionId: r.extension_id,
    contributionId: r.contribution_id,
    enabled: r.enabled === 1,
    order: r.sort_order,
    roles: r.roles_json === null ? null : (JSON.parse(r.roles_json) as string[]),
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  };
}

export function listContributionSettings(db: DatabaseSync): readonly ContributionSettingRow[] {
  const rows = db
    .prepare(
      `SELECT app_id, extension_id, contribution_id, enabled, sort_order, roles_json, updated_by, updated_at
       FROM contribution_settings ORDER BY app_id, extension_id, contribution_id`,
    )
    .all() as unknown as RawSetting[];
  return rows.map(mapSetting);
}

export function getContributionSetting(
  db: DatabaseSync,
  appId: string,
  extensionId: string,
  contributionId: string,
): ContributionSettingRow | undefined {
  const row = db
    .prepare(
      `SELECT app_id, extension_id, contribution_id, enabled, sort_order, roles_json, updated_by, updated_at
       FROM contribution_settings WHERE app_id = ? AND extension_id = ? AND contribution_id = ?`,
    )
    .get(appId, extensionId, contributionId) as RawSetting | undefined;
  return row === undefined ? undefined : mapSetting(row);
}

/** Upsert owner configuration; unspecified fields keep their current value. */
export function setContributionSetting(
  db: DatabaseSync,
  key: { readonly appId: string; readonly extensionId: string; readonly contributionId: string },
  patch: ContributionSettingPatch,
  updatedBy: string,
  now: Date = new Date(),
): ContributionSettingRow {
  assertId(key.appId, 'appId', 128);
  assertId(key.extensionId, 'extensionId', 128);
  assertId(key.contributionId, 'contributionId', 64);
  assertId(updatedBy, 'updatedBy', 128);
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
    throw new PlatformError('VALIDATION_FAILED', 'enabled must be a boolean');
  }
  if (
    patch.order !== undefined &&
    patch.order !== null &&
    (!Number.isInteger(patch.order) || patch.order < -1000 || patch.order > 1000)
  ) {
    throw new PlatformError('VALIDATION_FAILED', 'order must be an integer -1000..1000');
  }
  let roles: string[] | null | undefined;
  if (patch.roles !== undefined) {
    if (patch.roles === null) {
      roles = null;
    } else {
      if (!Array.isArray(patch.roles) || patch.roles.length > MAX_ROLES) {
        throw new PlatformError('VALIDATION_FAILED', `roles must be an array of ≤ ${MAX_ROLES}`);
      }
      roles = [];
      for (const r of patch.roles) {
        if (typeof r !== 'string' || !ROLE.test(r)) {
          throw new PlatformError('VALIDATION_FAILED', `invalid role "${String(r)}"`);
        }
        if (!roles.includes(r)) roles.push(r);
      }
      roles.sort();
    }
  }
  const current = getContributionSetting(db, key.appId, key.extensionId, key.contributionId);
  const next = {
    enabled: patch.enabled ?? current?.enabled ?? true,
    order: patch.order !== undefined ? patch.order : (current?.order ?? null),
    roles: roles !== undefined ? roles : (current?.roles ?? null),
  };
  db.prepare(
    `INSERT INTO contribution_settings
       (app_id, extension_id, contribution_id, enabled, sort_order, roles_json, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (app_id, extension_id, contribution_id) DO UPDATE SET
       enabled = excluded.enabled, sort_order = excluded.sort_order, roles_json = excluded.roles_json,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(
    key.appId,
    key.extensionId,
    key.contributionId,
    next.enabled ? 1 : 0,
    next.order,
    next.roles === null ? null : JSON.stringify(next.roles),
    updatedBy,
    now.toISOString(),
  );
  return getContributionSetting(db, key.appId, key.extensionId, key.contributionId)!;
}

export function getImplementationChoice(
  db: DatabaseSync,
  interfaceId: string,
): ImplementationChoiceRow | undefined {
  const row = db
    .prepare(
      `SELECT interface_id, app_id, view_id, updated_by, updated_at
       FROM interface_implementation_choice WHERE interface_id = ?`,
    )
    .get(interfaceId) as
    | {
        interface_id: string;
        app_id: string;
        view_id: string;
        updated_by: string;
        updated_at: string;
      }
    | undefined;
  return row === undefined
    ? undefined
    : {
        interfaceId: row.interface_id,
        appId: row.app_id,
        viewId: row.view_id,
        updatedBy: row.updated_by,
        updatedAt: row.updated_at,
      };
}

export function setImplementationChoice(
  db: DatabaseSync,
  choice: { readonly interfaceId: string; readonly appId: string; readonly viewId: string },
  updatedBy: string,
  now: Date = new Date(),
): ImplementationChoiceRow {
  assertId(choice.interfaceId, 'interfaceId', 128);
  assertId(choice.appId, 'appId', 128);
  assertId(choice.viewId, 'viewId', 128);
  assertId(updatedBy, 'updatedBy', 128);
  db.prepare(
    `INSERT INTO interface_implementation_choice (interface_id, app_id, view_id, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (interface_id) DO UPDATE SET
       app_id = excluded.app_id, view_id = excluded.view_id,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(choice.interfaceId, choice.appId, choice.viewId, updatedBy, now.toISOString());
  return getImplementationChoice(db, choice.interfaceId)!;
}

export function clearImplementationChoice(db: DatabaseSync, interfaceId: string): boolean {
  const r = db
    .prepare(`DELETE FROM interface_implementation_choice WHERE interface_id = ?`)
    .run(interfaceId);
  return Number(r.changes) > 0;
}
