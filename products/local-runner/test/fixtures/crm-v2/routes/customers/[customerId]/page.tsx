/**
 * /customers/:customerId — CRM v2 profile with Slot composition (ADR-0012).
 */
import { useEffect, useState } from 'react';
import { Slot, useInvoke, useNavigate, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: 'crm.customer.page',
  title: 'Customer',
  route: '/customers/:customerId',
  implements: { interface: 'crm.customer.profile', range: '^1.0.0' },
};

type Customer = {
  id: string;
  companyName: string;
  status: 'active' | 'inactive' | 'suspended';
  industry: string | null;
  ownerId: string;
  email: string | null;
};

export default function Page({ params }: { params: { customerId?: string } }) {
  const customerId = typeof params.customerId === 'string' ? params.customerId : '';
  const invoke = useInvoke();
  const navigate = useNavigate();
  const toast = useToast();
  const [row, setRow] = useState<Customer | undefined>();
  const [loading, setLoading] = useState(true);
  const [notesEpoch, setNotesEpoch] = useState(0);

  useEffect(() => {
    if (!customerId) return;
    let cancelled = false;
    setLoading(true);
    void invoke('crm.customers.get', { id: customerId })
      .then((out) => {
        if (!cancelled) setRow(out as Customer);
      })
      .catch((err) => {
        if (!cancelled) toast(err instanceof Error ? err.message : String(err), 'error');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [customerId]);

  return (
    <div
      style={{
        fontFamily: 'ui-sans-serif, system-ui, sans-serif',
        padding: 24,
        maxWidth: 960,
        margin: '0 auto',
      }}
    >
      <button type="button" onClick={() => navigate('/customers')} style={{ marginBottom: 12 }}>
        ← Customers
      </button>
      <h1 style={{ fontSize: 28, margin: '0 0 8px' }}>
        {loading ? 'Loading…' : (row?.companyName ?? 'Customer')}
      </h1>
      {row ? (
        <dl style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 8, marginBottom: 20 }}>
          <dt style={{ color: '#666' }}>Id</dt>
          <dd style={{ margin: 0 }}>{row.id}</dd>
          <dt style={{ color: '#666' }}>Email</dt>
          <dd style={{ margin: 0 }}>{row.email ?? '—'}</dd>
          <dt style={{ color: '#666' }}>Status</dt>
          <dd style={{ margin: 0 }}>{row.status}</dd>
          <dt style={{ color: '#666' }}>Industry</dt>
          <dd style={{ margin: 0 }}>{row.industry ?? '—'}</dd>
          <dt style={{ color: '#666' }}>Owner</dt>
          <dd style={{ margin: 0 }}>{row.ownerId}</dd>
        </dl>
      ) : null}

      <Slot
        id="toolbar"
        customerId={customerId}
        customer={row ?? null}
        onNoteAdded={() => setNotesEpoch((n) => n + 1)}
      />

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.2fr)',
          gap: 16,
          marginTop: 16,
          alignItems: 'start',
        }}
      >
        <Slot id="sidebar" customerId={customerId} customer={row ?? null} notesEpoch={notesEpoch} />
        <Slot id="tabs" customerId={customerId} customer={row ?? null} />
      </div>
    </div>
  );
}
