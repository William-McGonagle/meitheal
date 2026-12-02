/**
 * JSON Schema (draft-07-ish) for the authorized catalog document.
 * Used by agents and validators; does not expose private source.
 */
export const AUTHORIZED_CATALOG_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://platform.local/schemas/authorized-catalog-v1.json',
  title: 'Platform authorized catalog',
  type: 'object',
  required: [
    'kind',
    'formatVersion',
    'generatedAt',
    'filtered',
    'runtime',
    'schemas',
    'functions',
    'uiSlots',
    'events',
    'apps',
    'grants',
  ],
  additionalProperties: true,
  properties: {
    kind: { const: 'platform.authorized-catalog' },
    formatVersion: { const: 1 },
    generatedAt: { type: 'string', minLength: 1 },
    filtered: { type: 'boolean' },
    fingerprint: { type: 'string' },
    subject: {},
    runtime: {
      type: 'object',
      additionalProperties: true,
      properties: {
        runner: { type: 'string' },
        sdk: { type: 'string' },
        acceptedSdkRange: { type: 'string' },
        protocol: { type: 'array', items: { type: 'string' } },
        capabilities: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'version', 'status'],
            properties: {
              id: { type: 'string' },
              version: { type: 'string' },
              status: { type: 'string' },
              reason: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
      },
    },
    schemas: { type: 'array', items: { type: 'object', additionalProperties: true } },
    functions: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'version'],
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          version: { type: 'string' },
          semantics: { type: 'string' },
          sideEffects: {
            type: 'array',
            items: { enum: ['none', 'read', 'write', 'invoke', 'emit', 'unknown'] },
          },
          exampleCall: {
            type: 'object',
            properties: {
              input: {},
              notes: { type: 'string' },
            },
            additionalProperties: false,
          },
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
        },
      },
    },
    uiSlots: {
      type: 'array',
      items: {
        type: 'object',
        required: ['extensionId'],
        additionalProperties: true,
        properties: {
          extensionId: { type: 'string' },
          slotContext: { type: 'object' },
          semantics: { type: 'string' },
        },
      },
    },
    events: { type: 'array', items: { type: 'object', additionalProperties: true } },
    apps: { type: 'array', items: { type: 'object', additionalProperties: true } },
    grants: { type: 'array', items: { type: 'object', additionalProperties: true } },
    activeReleaseId: { type: ['string', 'null'] },
  },
} as const;

export type AuthorizedCatalogJsonSchema = typeof AUTHORIZED_CATALOG_JSON_SCHEMA;
