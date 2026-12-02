import {
  CHECK_ID_PATTERN,
  FIELD_ID_PATTERN,
  INDEX_ID_PATTERN,
  NAME_PATTERN,
  RESERVED_PREFIX,
  TABLE_ID_PATTERN,
} from './limits.js';

export type IdentifierKind = 'name' | 'tableId' | 'fieldId' | 'indexId' | 'checkId';

export function isReserved(value: string): boolean {
  return value.toLowerCase().startsWith(RESERVED_PREFIX);
}

export function identifierError(kind: IdentifierKind, value: string): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return `${kind} must be a non-empty string`;
  }
  if (isReserved(value)) {
    return `${kind} "${value}" uses reserved prefix "${RESERVED_PREFIX}"`;
  }

  const pattern =
    kind === 'name'
      ? NAME_PATTERN
      : kind === 'tableId'
        ? TABLE_ID_PATTERN
        : kind === 'fieldId'
          ? FIELD_ID_PATTERN
          : kind === 'indexId'
            ? INDEX_ID_PATTERN
            : CHECK_ID_PATTERN;

  if (!pattern.test(value)) {
    return `${kind} "${value}" does not match required grammar`;
  }
  return undefined;
}

export function assertIdentifier(kind: IdentifierKind, value: string, path: string): void {
  const err = identifierError(kind, value);
  if (err) {
    throw new SchemaAuthoringError(err, path);
  }
}

export class SchemaAuthoringError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(message);
    this.name = 'SchemaAuthoringError';
    this.path = path;
  }
}
