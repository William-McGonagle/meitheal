import { defineWorkflow, expr } from '@meitheal/workflows';

/**
 * Triggered by invoice.paid → load CRM customer → create Notes follow-up →
 * LOCAL APPROVAL → simulated notify (no real external send).
 */
export const invoiceFollowup = defineWorkflow({
  id: 'crm.invoice-followup',
  version: '1.0.0',
  triggers: [
    {
      kind: 'event',
      eventContractId: 'invoice.paid',
      versionRange: '^1.0.0',
    },
    { kind: 'manual' },
  ],
  entry: 'load_customer',
  steps: {
    load_customer: {
      name: 'Load customer',
      kind: 'invoke',
      functionId: 'crm.customers.get',
      versionRange: '^1.0.0',
      input: expr.object({
        id: expr.ref('input.customerId'),
      }),
      next: 'add_note',
    },
    add_note: {
      name: 'Add follow-up note',
      kind: 'invoke',
      functionId: 'crm.notes.create',
      versionRange: '^1.0.0',
      input: expr.object({
        customerId: expr.ref('input.customerId'),
        body: expr.lit('Follow-up: invoice paid — pending owner approval for notification.'),
        authorId: expr.lit('workflow:crm.invoice-followup'),
      }),
      next: 'ask_approval',
    },
    ask_approval: {
      name: 'Approve simulated email',
      kind: 'approve',
      message: expr.lit('Approve simulated follow-up email to customer owner?'),
      next: 'notify',
      onDeny: { action: 'goto', stepId: 'denied' },
    },
    notify: {
      name: 'Simulated notification',
      kind: 'invoke',
      functionId: 'crm.notify-owner',
      versionRange: '^1.0.0',
      input: expr.object({
        customerId: expr.ref('input.customerId'),
        invoiceId: expr.ref('input.invoiceId'),
        channel: expr.lit('email-sim'),
        subject: expr.lit('Thank you for your payment'),
      }),
      next: 'done',
    },
    done: {
      kind: 'succeed',
      output: expr.object({ status: expr.lit('ok') }),
    },
    denied: {
      kind: 'succeed',
      output: expr.object({ status: expr.lit('denied') }),
    },
  },
});
