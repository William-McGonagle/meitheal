import type { FieldTypeIR } from '@meitheal/schema';

/**
 * Proven lossless type conversions eligible for automatic `cast` derivation.
 *
 * Cast mapping notation follows schema evolution: `{ from, to }` means the
 * **consumer** field has type `from` and the **physical** field has type `to`
 * (the storage was widened). Read projects physical→consumer; write expands
 * consumer→physical.
 *
 * | from → to (consumer → physical) | Why lossless |
 * |---------------------------------|--------------|
 * | integer → bigint | Every consumer integer fits bigint wire |
 * | integer → decimal(p,s) | When p − s ≥ 10 (safe-int digit room) |
 * | decimal(p,s) → decimal(p',s') | When p'≥p and s'≥s (widen) |
 * | text → text | Identity (no-op cast; prefer `field`) |
 * | uuid → text | Consumer uuid is valid text physically |
 * | enum → text | Consumer enum values are text physically |
 * | date → timestamp | Consumer date embeds as midnight UTC timestamp |
 *
 * **Rejected (lossy / ambiguous):** decimal narrow, bigint→integer as evolution,
 * text→uuid, text→enum, timestamp→date, boolean↔integer, any json conversion.
 *
 * **Writable:** all listed pairs except when physical is freer than consumer in a
 * way that invents values (none of the widening pairs invent on write).
 * uuid→text and enum→text ARE writable (consumer is stricter).
 *
 * **Sortable / filterable:** all listed pairs preserve order and equality.
 */

export type CastPair = { readonly from: string; readonly to: string };

function typeLabel(t: FieldTypeIR): string {
  if (t.kind === 'decimal') return `decimal(${t.precision},${t.scale})`;
  if (t.kind === 'enum') return 'enum';
  return t.kind;
}

function decimalRoom(t: FieldTypeIR): boolean {
  return t.kind === 'decimal' && t.precision - t.scale >= 10;
}

/**
 * Returns evolution cast descriptor when consumer type `fromType` widens to
 * physical type `toType` with a proven lossless conversion. Otherwise undefined.
 */
export function losslessCast(
  consumerType: FieldTypeIR,
  physicalType: FieldTypeIR,
): CastPair | undefined {
  // Same kind widenings
  if (consumerType.kind === 'decimal' && physicalType.kind === 'decimal') {
    if (
      physicalType.precision >= consumerType.precision &&
      physicalType.scale >= consumerType.scale &&
      (physicalType.precision !== consumerType.precision ||
        physicalType.scale !== consumerType.scale)
    ) {
      return {
        from: typeLabel(consumerType),
        to: typeLabel(physicalType),
      };
    }
    return undefined;
  }

  if (consumerType.kind === physicalType.kind) {
    // Identical types use `field`, not `cast`.
    return undefined;
  }

  if (consumerType.kind === 'integer' && physicalType.kind === 'bigint') {
    return { from: 'integer', to: 'bigint' };
  }

  if (
    consumerType.kind === 'integer' &&
    physicalType.kind === 'decimal' &&
    decimalRoom(physicalType)
  ) {
    return {
      from: 'integer',
      to: typeLabel(physicalType),
    };
  }

  if (consumerType.kind === 'uuid' && physicalType.kind === 'text') {
    return { from: 'uuid', to: 'text' };
  }

  if (consumerType.kind === 'enum' && physicalType.kind === 'text') {
    return { from: 'enum', to: 'text' };
  }

  if (consumerType.kind === 'date' && physicalType.kind === 'timestamp') {
    return { from: 'date', to: 'timestamp' };
  }

  return undefined;
}

/** True when declared from/to match a proven lossless pair for the field types. */
export function isAllowedCast(
  consumerType: FieldTypeIR,
  physicalType: FieldTypeIR,
  declaredFrom: string,
  declaredTo: string,
): boolean {
  const pair = losslessCast(consumerType, physicalType);
  if (!pair) return false;
  return pair.from === declaredFrom && pair.to === declaredTo;
}

/** All allow-listed casts are writable (consumer is the narrower/stricter side). */
export function castWritable(_from: string, _to: string): boolean {
  return true;
}
