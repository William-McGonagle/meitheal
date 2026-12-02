import { z } from 'zod';
import { MAX_STABLE_ID_LENGTH } from './limits.js';

/**
 * Stable identifier grammar for tables, fields and references.
 * Opaque to callers — never interpreted as SQL, physical names or expressions.
 * Matches: letter, then letters/digits/underscore/dot/hyphen, max 128 chars.
 */
export const STABLE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;

const stableIdBase = z
  .string()
  .min(1)
  .max(MAX_STABLE_ID_LENGTH)
  .regex(STABLE_ID_PATTERN, 'must be a stable id (letter then [A-Za-z0-9_.-])');

export const tableIdSchema = stableIdBase.brand<'TableId'>();
export type TableId = z.infer<typeof tableIdSchema>;

export const fieldIdSchema = stableIdBase.brand<'FieldId'>();
export type FieldId = z.infer<typeof fieldIdSchema>;

export const referenceIdSchema = stableIdBase.brand<'ReferenceId'>();
export type ReferenceId = z.infer<typeof referenceIdSchema>;

/** Aggregate result alias — same grammar, distinct brand. */
export const aggregateAliasSchema = stableIdBase.brand<'AggregateAlias'>();
export type AggregateAlias = z.infer<typeof aggregateAliasSchema>;
