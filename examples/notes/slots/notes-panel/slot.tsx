import { useEffect, useState } from 'react';
import { useInvoke, useSlotProps, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: 'notes.panel',
  title: 'Notes',
  target: { interface: 'crm.customer.profile', range: '^1.0.0', slot: 'sidebar' },
  contributionId: 'panel',
  extensionId: 'notes.profile',
  order: 10,
};

type Note = { id: string; body: string; authorId: string; createdAt: string };

type Props = {
  customerId?: string;
  notesEpoch?: number;
};

export default function NotesPanelSlot() {
  const { customerId: fromProps, notesEpoch } = useSlotProps<Props>();
  const customerId = typeof fromProps === 'string' ? fromProps : '';
  const invoke = useInvoke();
  const toast = useToast();
  const [notes, setNotes] = useState<Note[]>([]);

  useEffect(() => {
    if (!customerId) return;
    void invoke('crm.notes.list', { customerId })
      .then((out) => {
        const rows = (out as { rows?: Note[] })?.rows;
        setNotes(Array.isArray(rows) ? rows : []);
      })
      .catch((err) => toast(err instanceof Error ? err.message : String(err), 'error'));
  }, [customerId, notesEpoch]);

  return (
    <div style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif', padding: 4 }}>
      <h2 style={{ fontSize: 16, margin: '0 0 8px' }}>Notes</h2>
      {notes.length === 0 ? (
        <p style={{ color: '#666', margin: 0 }}>No notes yet.</p>
      ) : (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {notes.map((n) => (
            <li key={n.id} style={{ marginBottom: 8 }}>
              {n.body}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
