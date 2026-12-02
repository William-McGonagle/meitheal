export type CustomerRow = {
  id: string;
  name: string;
  active: boolean;
  ownerId: string;
  email: string | null;
};

export function rowFromDb(raw: Record<string, unknown> | null | undefined): CustomerRow | null {
  if (!raw) return null;
  return {
    id: String(raw['fld_id'] ?? raw['id'] ?? ''),
    name: String(raw['fld_name'] ?? raw['name'] ?? ''),
    active: Boolean(raw['fld_active'] ?? raw['active'] ?? false),
    ownerId: String(raw['fld_owner'] ?? raw['ownerId'] ?? ''),
    email:
      raw['fld_email'] === null || raw['email'] === null
        ? null
        : String(raw['fld_email'] ?? raw['email'] ?? '') || null,
  };
}

export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (!c?.randomUUID) throw new Error('crypto.randomUUID is unavailable in this runtime');
  return c.randomUUID();
}
