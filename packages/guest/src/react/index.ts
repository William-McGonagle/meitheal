/**
 * @meitheal/guest/react — React helpers for ADR-0012 guest frames.
 * Guests own their HTML/CSS; this package does not depend on Astryx.
 */

export {
  GuestProvider,
  useGuestContext,
  type GuestContextValue,
  type GuestProviderProps,
} from './context.js';

export {
  useInvoke,
  useNavigate,
  useToast,
  useGuestParams,
  useGuestReady,
  useSlotClaim,
  useSlotProps,
} from './hooks.js';

export { Slot, type SlotProps } from './Slot.js';
/** @deprecated Use `Slot`. */
export { SlotOutlet, type SlotOutletProps } from './SlotOutlet.js';

export { createGuestApp, type CreateGuestAppOptions } from './createGuestApp.js';

export { splitSlotProps, type SplitSlotPropsResult } from './slot-props.js';
