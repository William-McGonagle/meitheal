/**
 * /customers — CRM v2 React guest page (ADR-0012).
 */
import { useEffect, useState } from 'react';
import { useInvoke, useNavigate, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: 'crm.customers.list',
  title: 'Customers',
  route: '/customers',
};

type Row = {
  id: string;
  companyName: string;
  status: 'active' | 'inactive' | 'suspended';
  industry: string | null;
  email: string | null;
};

export default function Page() {
  const invoke = useInvoke();
  const navigate = useNavigate();
  const toast = useToast();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void invoke('crm.customers.list', { limit: 50 })
      .then((out) => {
        if (!cancelled) {
          const data = out as { rows?: Row[] };
          setRows(Array.isArray(data?.rows) ? data.rows : []);
        }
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
  }, []);

  return (
    <div
      style={{
        fontFamily: 'ui-sans-serif, system-ui, sans-serif',
        padding: 24,
        maxWidth: 960,
        margin: '0 auto',
      }}
    >
      <h1 style={{ fontSize: 28, margin: '0 0 8px' }}>Customers</h1>
      <p style={{ color: '#555', marginBottom: 16 }}>CRM v2 list — companyName + status.</p>
      {loading ? <p>Loading…</p> : null}
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {rows.map((row) => (
          <li key={row.id} style={{ borderBottom: '1px solid #eee', padding: '12px 0' }}>
            <button
              type="button"
              onClick={() => navigate(`/customers/${row.id}`)}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                font: 'inherit',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <strong>{row.companyName}</strong>
              <span style={{ color: '#666', marginLeft: 8 }}>{row.status}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
