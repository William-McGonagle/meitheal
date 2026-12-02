import type { CheckConstraintIR } from './ir-types.js';

/**
 * Ergonomic builders for the safe check-constraint AST.
 * Regex is intentionally NOT provided — pattern matching is out of the safe grammar.
 */
export const check = {
  eq(fieldId: string, value: string | number | boolean): CheckConstraintIR {
    return { kind: 'comparison', fieldId, op: 'eq', value };
  },
  neq(fieldId: string, value: string | number | boolean): CheckConstraintIR {
    return { kind: 'comparison', fieldId, op: 'neq', value };
  },
  lt(fieldId: string, value: string | number | boolean): CheckConstraintIR {
    return { kind: 'comparison', fieldId, op: 'lt', value };
  },
  lte(fieldId: string, value: string | number | boolean): CheckConstraintIR {
    return { kind: 'comparison', fieldId, op: 'lte', value };
  },
  gt(fieldId: string, value: string | number | boolean): CheckConstraintIR {
    return { kind: 'comparison', fieldId, op: 'gt', value };
  },
  gte(fieldId: string, value: string | number | boolean): CheckConstraintIR {
    return { kind: 'comparison', fieldId, op: 'gte', value };
  },
  inSet(fieldId: string, values: readonly (string | number | boolean)[]): CheckConstraintIR {
    return { kind: 'in-set', fieldId, values: [...values] };
  },
  notNull(fieldId: string): CheckConstraintIR {
    return { kind: 'not-null', fieldId };
  },
  length(
    fieldId: string,
    bounds: { readonly min?: number; readonly max?: number },
  ): CheckConstraintIR {
    return {
      kind: 'length',
      fieldId,
      ...(bounds.min !== undefined ? { min: bounds.min } : {}),
      ...(bounds.max !== undefined ? { max: bounds.max } : {}),
    };
  },
  and(...children: CheckConstraintIR[]): CheckConstraintIR {
    return { kind: 'and', children };
  },
  or(...children: CheckConstraintIR[]): CheckConstraintIR {
    return { kind: 'or', children };
  },
  not(child: CheckConstraintIR): CheckConstraintIR {
    return { kind: 'not', child };
  },
} as const;
