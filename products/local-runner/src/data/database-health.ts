/**
 * Runner-side overlay for logical-database health after migration recovery failures.
 * Control-plane status remains active/retired; the runner reports `unhealthy` when a
 * recoverable migration could not be finished for that database.
 */

export interface DatabaseHealthTracker {
  markUnhealthy(databaseAlias: string): void;
  clear(databaseAlias: string): void;
  isUnhealthy(databaseAlias: string): boolean;
  aliases(): readonly string[];
}

export function createDatabaseHealthTracker(): DatabaseHealthTracker {
  const unhealthy = new Set<string>();
  return {
    markUnhealthy(databaseAlias) {
      unhealthy.add(databaseAlias);
    },
    clear(databaseAlias) {
      unhealthy.delete(databaseAlias);
    },
    isUnhealthy(databaseAlias) {
      return unhealthy.has(databaseAlias);
    },
    aliases() {
      return [...unhealthy];
    },
  };
}

/** Overlay control-plane status with runner recovery health. */
export function reportedDatabaseStatus(
  status: string,
  alias: string,
  health: DatabaseHealthTracker,
): string {
  return health.isUnhealthy(alias) ? 'unhealthy' : status;
}
