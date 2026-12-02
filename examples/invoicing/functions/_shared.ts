export type InvoiceRow = {
  id: string;
  customerId: string;
  amountCents: number;
  status: string;
  createdAt: string;
  paidAt: string | null;
};

export function mapInvoice(raw: Record<string, unknown>): InvoiceRow {
  return {
    id: String(raw['fld_id'] ?? ''),
    customerId: String(raw['fld_customer'] ?? ''),
    amountCents: Number(raw['fld_amount'] ?? 0),
    status: String(raw['fld_status'] ?? 'open'),
    createdAt: String(raw['fld_created'] ?? ''),
    paidAt: raw['fld_paid_at'] == null ? null : String(raw['fld_paid_at']),
  };
}

export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (!c?.randomUUID) throw new Error('crypto.randomUUID is unavailable in this runtime');
  return c.randomUUID();
}
