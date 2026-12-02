/**
 * Host-owned Dialog. Focus trap, Escape/close, aria-modal, and return-focus
 * are delegated to Astryx Dialog (native <dialog showModal>).
 * Guest trees never touch DOM focus APIs.
 */

import { useEffect, useRef } from 'react';
import { Dialog } from '@astryxdesign/core/Dialog';
import { DialogHeader } from '@astryxdesign/core/Dialog';
import { Layout } from '@astryxdesign/core/Layout';
import { LayoutContent } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';
import type { ActionRef } from '@meitheal/ui-protocol';
import { sanitizeText } from '@meitheal/ui-protocol';

export interface DialogHostProps {
  readonly title: string;
  readonly open: boolean;
  readonly onClose: ActionRef | undefined;
  readonly onAction: (ref: ActionRef) => void;
  readonly children: React.ReactNode;
  readonly triggerRef?: React.RefObject<HTMLElement | null>;
}

export function DialogHost({
  title,
  open,
  onClose,
  onAction,
  children,
  triggerRef,
}: DialogHostProps) {
  const wasOpen = useRef(false);
  const safeTitle = sanitizeText(title);

  useEffect(() => {
    if (wasOpen.current && !open) {
      // Return focus to the trigger that opened the dialog.
      const el = triggerRef?.current;
      if (el && typeof el.focus === 'function') {
        el.focus();
      }
    }
    wasOpen.current = open;
  }, [open, triggerRef]);

  const requestClose = () => {
    if (onClose !== undefined) onAction(onClose);
  };

  return (
    <Dialog
      isOpen={open}
      purpose="form"
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
      aria-modal="true"
      aria-label={safeTitle}
    >
      <Layout
        header={<DialogHeader title={safeTitle} onOpenChange={(next) => !next && requestClose()} />}
        content={
          <LayoutContent>
            <VStack gap={3}>{children}</VStack>
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
