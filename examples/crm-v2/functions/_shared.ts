export type CustomerRow = {
  id: string;
  companyName: string;
  status: 'active' | 'inactive' | 'suspended';
  industry: string | null;
  ownerId: string;
  email: string | null;
};

export function rowFromDb(raw: Record<string, unknown> | null | undefined): CustomerRow | null {
  if (!raw) return null;
  const statusRaw = String(raw['fld_status'] ?? raw['status'] ?? 'inactive');
  const status =
    statusRaw === 'active' || statusRaw === 'inactive' || statusRaw === 'suspended'
      ? statusRaw
      : 'inactive';
  return {
    id: String(raw['fld_id'] ?? raw['id'] ?? ''),
    companyName: String(raw['fld_name'] ?? raw['companyName'] ?? ''),
    status,
    industry:
      raw['fld_industry'] === null || raw['industry'] === null
        ? null
        : String(raw['fld_industry'] ?? raw['industry'] ?? '') || null,
    ownerId: String(raw['fld_owner'] ?? raw['ownerId'] ?? ''),
    email:
      raw['fld_email'] === null || raw['email'] === null
        ? null
        : String(raw['fld_email'] ?? raw['email'] ?? '') || null,
  };
}

/** Portable UUID v4 (the id column is `uuid`; non-UUID ids fail query validation). */
export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (!c?.randomUUID) throw new Error('crypto.randomUUID is unavailable in this runtime');
  return c.randomUUID();
}
