import { useState } from 'react';
import { useInvoke, useSlotProps, useToast } from '@meitheal/guest/react';

export const metadata = {
  id: 'notes.add',
  title: 'Add note',
  target: { interface: 'crm.customer.profile', range: '^1.0.0', slot: 'toolbar' },
  contributionId: 'add',
  extensionId: 'notes.profile',
  order: 10,
};

type Props = {
  customerId?: string;
  onNoteAdded?: () => void | Promise<unknown>;
};

export default function NotesAddSlot() {
  const { customerId: fromProps, onNoteAdded } = useSlotProps<Props>();
  const customerId = typeof fromProps === 'string' ? fromProps : '';
  const invoke = useInvoke();
  const toast = useToast();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!customerId || !body.trim()) return;
        setBusy(true);
        void invoke('crm.notes.create', { customerId, body: body.trim() })
          .then(async () => {
            toast('Note added', 'success');
            setBody('');
            await onNoteAdded?.();
          })
          .catch((err) => toast(err instanceof Error ? err.message : String(err), 'error'))
          .finally(() => setBusy(false));
      }}
      style={{ display: 'flex', gap: 8, fontFamily: 'ui-sans-serif, system-ui, sans-serif' }}
    >
      <input
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="Add a note…"
        style={{ flex: 1, padding: '8px 10px', border: '1px solid #ccc', borderRadius: 6 }}
      />
      <button type="submit" disabled={busy || !body.trim()}>
        Add
      </button>
    </form>
  );
}
