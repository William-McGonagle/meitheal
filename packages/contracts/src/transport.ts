import type { WireResult } from './errors.js';
import type { CapabilityDiscovery } from './capabilities.js';
import type {
  HandshakeRequest,
  HandshakeResponse,
  InvocationRequest,
  InvocationResponse,
} from './protocol.js';

export interface CallOptions {
  /** Aborts the in-flight call. Transports must surface this as CANCELLED. */
  signal?: AbortSignal;
}

/**
 * Transport between an SDK client and a runtime (local loopback HTTP, hosted RPC, in-process test double).
 * Protocol-level failures are returned as `{ ok: false, error }` values. A transport may only throw for
 * failures of the transport itself (network down, aborted), and must then throw a PlatformError.
 */
export interface Transport {
  handshake(
    request: HandshakeRequest,
    options?: CallOptions,
  ): Promise<WireResult<HandshakeResponse>>;
  invoke(
    request: InvocationRequest,
    options?: CallOptions,
  ): Promise<WireResult<InvocationResponse>>;
  capabilities(options?: CallOptions): Promise<WireResult<CapabilityDiscovery>>;
}

/** Endpoint names shared by wire transports. */
export const TRANSPORT_OPERATIONS = ['handshake', 'invoke', 'capabilities'] as const;
export type TransportOperation = (typeof TRANSPORT_OPERATIONS)[number];
