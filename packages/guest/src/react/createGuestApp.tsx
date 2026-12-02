import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';
import { GuestProvider } from './context.js';

export interface CreateGuestAppOptions {
  readonly rootId?: string;
  readonly shellOrigin?: string;
  readonly render: () => ReactNode;
}

/**
 * Boot a guest React tree under `#root` (or `rootId`) wrapped in {@link GuestProvider}.
 */
export function createGuestApp(options: CreateGuestAppOptions): void {
  const id = options.rootId ?? 'root';
  const el = document.getElementById(id);
  if (!el) throw new Error(`guest root #${id} not found`);
  const root = createRoot(el);
  root.render(
    <GuestProvider
      {...(options.shellOrigin !== undefined ? { shellOrigin: options.shellOrigin } : {})}
    >
      {options.render()}
    </GuestProvider>,
  );
}
