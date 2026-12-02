export type NoteRow = {
  id: string;
  customerId: string;
  body: string;
  authorId: string;
  createdAt: string;
};

export function mapNote(raw: Record<string, unknown>): NoteRow {
  return {
    id: String(raw['fld_id'] ?? ''),
    customerId: String(raw['fld_customer'] ?? ''),
    body: String(raw['fld_body'] ?? ''),
    authorId: String(raw['fld_author'] ?? ''),
    createdAt: String(raw['fld_created'] ?? ''),
  };
}

export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (!c?.randomUUID) throw new Error('crypto.randomUUID is unavailable in this runtime');
  return c.randomUUID();
}
