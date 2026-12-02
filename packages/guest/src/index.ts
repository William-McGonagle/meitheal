/**
 * @meitheal/guest — typed postMessage protocol for React guests.
 *
 * Guests never receive shell cookies and never call `/api/*` directly.
 * The trusted shell mediates invoke / navigate / toast after origin checks.
 */

export {
  GUEST_BRIDGE_CHANNEL,
  GUEST_BRIDGE_VERSION,
  contributionEntrySchema,
  guestToHostMessageSchema,
  hostToGuestMessageSchema,
  parseGuestToHost,
  parseHostToGuest,
  guestMsg,
  hostMsg,
  type ContributionEntry,
  type GuestToHostMessage,
  type HostToGuestMessage,
} from './messages.js';

export {
  createGuestBridgeClient,
  contributionGuestUrl,
  type GuestBridgeClientOptions,
} from './guest-client.js';

export {
  createHostBridgeClient,
  type HostBridgeClientOptions,
  type HostBridgeHandlers,
} from './host-client.js';
