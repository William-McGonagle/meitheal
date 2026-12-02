/**
 * /customers/:customerId — Next-like React page implementing crm.customer.profile.
 * Slot contributions (Notes / Invoicing) nest in-page via `<Slot>`.
 */
'rbac:crm-reader';

import { useEffect, useState } from 'react';
import { Slot, notFound, useAuth, useInvoke, useNavigate, useToast } from '@meitheal/guest/react';

export const metadata = {
 id: 'crm.customer.page',
 title: 'Customer',
 route: '/customers/:customerId',
 implements: { interface: 'crm.customer.profile', range: '^1.0.0' },
};

type Customer = {
 id: string;
 name: string;
 active: boolean;
 ownerId: string;
 email: string | null;
};

export default function Page({ params }: { params: { customerId?: string } }) {
 const customerId = typeof params.customerId === 'string' ? params.customerId : '';
 const auth = useAuth;
 const invoke = useInvoke;
 const navigate = useNavigate;
 const toast = useToast;
 const [row, setRow] = useState<Customer | undefined>;
 const [loading, setLoading] = useState(true);
 const [notesEpoch, setNotesEpoch] = useState(0);

 useEffect( => {
 if (!customerId) {
 notFound;
 }
 let cancelled = false;
 setLoading(true);
 void invoke('crm.customers.get', { id: customerId })
.then((out) => {
 if (!cancelled) setRow(out as Customer);
 })
.catch((err) => {
 if (cancelled) return;
 const message = err instanceof Error ? err.message : String(err);
 if (/not found/i.test(message)) {
 notFound;
 }
 toast(message, 'error');
 })
.finally( => {
 if (!cancelled) setLoading(false);
 });
 return  => {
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
 <button type="button" onClick={ => navigate('/customers')} style={{ marginBottom: 12 }}>
 ← Customers
 </button>
 {auth ? (
 <p style={{ color: '#666', fontSize: 13, margin: '0 0 8px' }}>
 Signed in as {auth.displayName}
 {auth.username ? ` (@${auth.username})` : ''}
 </p>
 ) : null}
 <h1 style={{ fontSize: 28, margin: '0 0 8px' }}>
 {loading ? 'Loading…' : (row?.name ?? 'Customer')}
 </h1>
 {row ? (
 <dl style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 8, marginBottom: 20 }}>
 <dt style={{ color: '#666' }}>Id</dt>
 <dd style={{ margin: 0 }}>{row.id}</dd>
 <dt style={{ color: '#666' }}>Email</dt>
 <dd style={{ margin: 0 }}>{row.email ?? '—'}</dd>
 <dt style={{ color: '#666' }}>Status</dt>
 <dd style={{ margin: 0 }}>{row.active ? 'Active' : 'Inactive'}</dd>
 <dt style={{ color: '#666' }}>Owner</dt>
 <dd style={{ margin: 0 }}>{row.ownerId}</dd>
 </dl>
 ) : null}

 <Slot
 id="toolbar"
 customerId={customerId}
 customer={row ?? null}
 onNoteAdded={ => setNotesEpoch((n) => n + 1)}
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
