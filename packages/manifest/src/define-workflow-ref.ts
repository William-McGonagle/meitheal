import { EventContractId, isValidVersion } from '@meitheal/contracts';
import { type TriggerIR, type WorkflowDefinition, WORKFLOW_ID_PATTERN } from '@meitheal/workflows';
import { ManifestAuthoringError } from './errors.js';
import { freezeDeep } from './freeze.js';
import { RESERVED_PREFIX } from './limits.js';
import { isValidBoundedRange } from './semver-range.js';

/**
 * Minimal workflow declaration for the app manifest.
 * Prefer wrapping a {@link WorkflowDefinition} from `@meitheal/workflows` when available.
 */
export interface WorkflowRefInput {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
}

export interface WorkflowRefDefinition {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
  /** Present when constructed from a full `@meitheal/workflows` definition. */
  readonly workflow?: WorkflowDefinition;
  readonly __brand: 'WorkflowRefDefinition';
}

function validateTriggers(triggers: readonly TriggerIR[], path: string): readonly TriggerIR[] {
  if (!Array.isArray(triggers) || triggers.length === 0) {
    throw new ManifestAuthoringError('workflow must declare at least one trigger', path);
  }
  if (triggers.length > 16) {
    throw new ManifestAuthoringError('workflow triggers exceed limit of 16', path);
  }
  const out: TriggerIR[] = [];
  for (let i = 0; i < triggers.length; i++) {
    const t = triggers[i];
    if (t === null || typeof t !== 'object') {
      throw new ManifestAuthoringError('trigger must be an object', `${path}[${i}]`);
    }
    if (t.kind === 'manual') {
      out.push({ kind: 'manual' });
      continue;
    }
    if (t.kind === 'schedule') {
      if (typeof t.cron !== 'string' || t.cron.length === 0 || t.cron.length > 128) {
        throw new ManifestAuthoringError('invalid cron', `${path}[${i}].cron`);
      }
      if (t.timezone !== undefined) {
        if (typeof t.timezone !== 'string' || t.timezone.length > 64) {
          throw new ManifestAuthoringError('invalid timezone', `${path}[${i}].timezone`);
        }
        out.push({ kind: 'schedule', cron: t.cron, timezone: t.timezone });
      } else {
        out.push({ kind: 'schedule', cron: t.cron });
      }
      continue;
    }
    if (t.kind === 'event') {
      const eid = EventContractId.safeParse(t.eventContractId);
      if (!eid.success) {
        throw new ManifestAuthoringError(
          `invalid eventContractId`,
          `${path}[${i}].eventContractId`,
        );
      }
      if (typeof t.versionRange !== 'string' || !isValidBoundedRange(t.versionRange)) {
        throw new ManifestAuthoringError(`invalid versionRange`, `${path}[${i}].versionRange`);
      }
      out.push({
        kind: 'event',
        eventContractId: eid.data,
        versionRange: t.versionRange,
      });
      continue;
    }
    throw new ManifestAuthoringError('unknown trigger kind', `${path}[${i}].kind`);
  }
  return out;
}

function validateIdVersion(id: string, version: string): { id: string; version: string } {
  if (typeof id !== 'string' || !WORKFLOW_ID_PATTERN.test(id)) {
    throw new ManifestAuthoringError(
      `workflow id must match workflow grammar (got "${String(id)}")`,
      'workflow.id',
    );
  }
  if (id.toLowerCase().startsWith(RESERVED_PREFIX)) {
    throw new ManifestAuthoringError(
      `workflow id uses reserved prefix "${RESERVED_PREFIX}"`,
      'workflow.id',
    );
  }
  if (typeof version !== 'string' || !isValidVersion(version)) {
    throw new ManifestAuthoringError(
      `workflow version must be a valid semver (got "${String(version)}")`,
      'workflow.version',
    );
  }
  return { id, version };
}

/**
 * Declare a workflow reference for the app manifest.
 * Accepts either a minimal `{ id, version, triggers }` or a full `WorkflowDefinition`.
 */
export function defineWorkflowRef(
  input: WorkflowRefInput | WorkflowDefinition,
): WorkflowRefDefinition {
  if (input === null || typeof input !== 'object') {
    throw new ManifestAuthoringError('defineWorkflowRef input must be an object', 'workflow');
  }

  const isFull =
    '__brand' in input && (input as { __brand?: string }).__brand === 'WorkflowDefinition';

  const { id, version } = validateIdVersion(input.id, input.version);
  const triggers = validateTriggers(input.triggers, 'workflow.triggers');

  if (isFull) {
    return freezeDeep({
      id,
      version,
      triggers,
      workflow: input as WorkflowDefinition,
      __brand: 'WorkflowRefDefinition',
    });
  }

  return freezeDeep({
    id,
    version,
    triggers,
    __brand: 'WorkflowRefDefinition',
  });
}

export interface WorkflowContractJson {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
}
