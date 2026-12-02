import { useEffect, useState } from 'react';
import { useInvoke, useSlotProps, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: 'invoicing.tab',
  title: 'Invoices',
  target: { interface: 'crm.customer.profile', range: '^1.0.0', slot: 'tabs' },
  contributionId: 'invoices-tab',
  extensionId: 'invoicing.profile',
  order: 20,
};

type Invoice = { id: string; amountCents: number; status: string };

type Props = {
  customerId?: string;
};

export default function InvoicesTabSlot() {
  const { customerId: fromProps } = useSlotProps<Props>();
  const customerId = typeof fromProps === 'string' ? fromProps : '';
  const invoke = useInvoke();
  const toast = useToast();
  const [rows, setRows] = useState<Invoice[]>([]);

  useEffect(() => {
    if (!customerId) return;
    void invoke('finance.invoices.list', { customerId })
      .then((out) => {
        const list = (out as { rows?: Invoice[] })?.rows;
        setRows(Array.isArray(list) ? list : []);
      })
      .catch((err) => toast(err instanceof Error ? err.message : String(err), 'error'));
  }, [customerId]);

  return (
    <div style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif', padding: 4 }}>
      <h2 style={{ fontSize: 16, margin: '0 0 8px' }}>Invoices</h2>
      {rows.length === 0 ? (
        <p style={{ color: '#666', margin: 0 }}>No invoices.</p>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid #ddd' }}>Id</th>
              <th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid #ddd' }}>
                Amount
              </th>
              <th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid #ddd' }}>
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ padding: 6, borderBottom: '1px solid #eee' }}>{r.id.slice(0, 8)}…</td>
                <td style={{ padding: 6, borderBottom: '1px solid #eee' }}>
                  ${(r.amountCents / 100).toFixed(2)}
                </td>
                <td style={{ padding: 6, borderBottom: '1px solid #eee' }}>{r.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
