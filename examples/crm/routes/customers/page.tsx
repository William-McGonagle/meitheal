/**
 * /customers — Next-like React page (ADR-0012).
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
  name: string;
  active: boolean;
  email: string | null;
};

export default function Page() {
  const invoke = useInvoke();
  const navigate = useNavigate();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async (filter: string) => {
    setLoading(true);
    try {
      const out = (await invoke('crm.customers.list', {
        limit: 50,
        ...(filter.trim() ? { q: filter.trim() } : {}),
      })) as { rows?: Row[] };
      setRows(Array.isArray(out?.rows) ? out.rows : []);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load('');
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
      <p style={{ color: '#555', marginBottom: 16 }}>
        CRM list page — real React state in a guest frame.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void load(q);
        }}
        style={{ display: 'flex', gap: 8, marginBottom: 16 }}
      >
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Filter by name…"
          style={{ flex: 1, padding: '8px 10px', border: '1px solid #ccc', borderRadius: 6 }}
        />
        <button type="submit" disabled={loading}>
          {loading ? 'Loading…' : 'Apply'}
        </button>
      </form>
      {rows.length === 0 && !loading ? (
        <p style={{ color: '#666' }}>No customers yet.</p>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left', borderBottom: '1px solid #ddd', padding: 8 }}>
                Name
              </th>
              <th style={{ textAlign: 'left', borderBottom: '1px solid #ddd', padding: 8 }}>
                Email
              </th>
              <th style={{ textAlign: 'left', borderBottom: '1px solid #ddd', padding: 8 }}>
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ padding: 8, borderBottom: '1px solid #eee' }}>
                  <button
                    type="button"
                    onClick={() => navigate(`/customers/${r.id}`)}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#0b57d0',
                      cursor: 'pointer',
                      padding: 0,
                      font: 'inherit',
                    }}
                  >
                    {r.name}
                  </button>
                </td>
                <td style={{ padding: 8, borderBottom: '1px solid #eee' }}>{r.email ?? '—'}</td>
                <td style={{ padding: 8, borderBottom: '1px solid #eee' }}>
                  {r.active ? 'Active' : 'Inactive'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
