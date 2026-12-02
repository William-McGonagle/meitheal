import { z } from 'zod';

/** Wire channel marker — all bridge messages carry this exact string. */
export const GUEST_BRIDGE_CHANNEL = 'platform.guest-bridge' as const;

export const GUEST_BRIDGE_VERSION = '1.0.0' as const;

const jsonPrimitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const jsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([jsonPrimitive, z.array(jsonValue), z.record(z.string(), jsonValue)]),
);

const correlationId = z.string().min(1).max(128);

/** Active contribution the host page may nest inside a `<Slot id>`. */
export const contributionEntrySchema = z
  .object({
    appId: z.string().min(1).max(128),
    viewId: z.string().min(1).max(256),
    guestUrl: z.string().min(1).max(2048),
    title: z.string().min(1).max(256),
    order: z.number().int().optional(),
    contributionId: z.string().min(1).max(128).optional(),
  })
  .strict();

export type ContributionEntry = z.infer<typeof contributionEntrySchema>;

/** Guest → shell (or nested guest → parent for slotCallback / ready) */
export const guestToHostMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('ready'),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('invoke'),
      correlationId,
      contractId: z.string().min(1).max(256),
      input: jsonValue.optional(),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('navigate'),
      route: z
        .string()
        .min(1)
        .max(512)
        .regex(/^\/[A-Za-z0-9/_:-]*$/),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('toast'),
      message: z.string().min(1).max(512),
      tone: z.enum(['info', 'success', 'warning', 'error']).optional(),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('resize'),
      heightPx: z.number().int().min(0).max(100_000),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('slot'),
      slotId: z.string().min(1).max(128),
      action: z.enum(['claim', 'release']),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('slotCallback'),
      correlationId,
      callbackId: z.string().min(1).max(128),
      args: z.array(jsonValue).max(16).optional(),
    })
    .strict(),
]);

/** Shell → guest (or parent guest → nested contribution) */
export const hostToGuestMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('init'),
      appId: z.string().min(1).max(128),
      viewId: z.string().min(1).max(256),
      params: z.record(z.string(), jsonValue).optional(),
      route: z.string().max(512).optional(),
      /** Active contributions keyed by interface slot id (host pages only). */
      contributions: z.record(z.string(), z.array(contributionEntrySchema).max(32)).optional(),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('invokeOk'),
      correlationId,
      output: jsonValue.optional(),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('invokeErr'),
      correlationId,
      error: z
        .object({
          code: z.string().min(1).max(128),
          message: z.string().min(1).max(1024),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('error'),
      code: z.string().min(1).max(128),
      message: z.string().min(1).max(1024),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('slotProps'),
      /** JSON-serializable prop bag from the host `<Slot>`. */
      props: z.record(z.string(), jsonValue),
      /** Function prop names exposed as bridged callbacks. */
      callbacks: z.array(z.string().min(1).max(128)).max(32).optional(),
    })
    .strict(),
  z
    .object({
      channel: z.literal(GUEST_BRIDGE_CHANNEL),
      version: z.literal(GUEST_BRIDGE_VERSION),
      type: z.literal('slotCallbackResult'),
      correlationId,
      ok: z.boolean(),
      result: jsonValue.optional(),
      error: z
        .object({
          code: z.string().min(1).max(128),
          message: z.string().min(1).max(1024),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

export type GuestToHostMessage = z.infer<typeof guestToHostMessageSchema>;
export type HostToGuestMessage = z.infer<typeof hostToGuestMessageSchema>;

export function parseGuestToHost(data: unknown): GuestToHostMessage | undefined {
  const r = guestToHostMessageSchema.safeParse(data);
  return r.success ? r.data : undefined;
}

export function parseHostToGuest(data: unknown): HostToGuestMessage | undefined {
  const r = hostToGuestMessageSchema.safeParse(data);
  return r.success ? r.data : undefined;
}

export function guestMsg<T extends GuestToHostMessage['type']>(
  type: T,
  rest: Omit<Extract<GuestToHostMessage, { type: T }>, 'channel' | 'version' | 'type'>,
): Extract<GuestToHostMessage, { type: T }> {
  return {
    channel: GUEST_BRIDGE_CHANNEL,
    version: GUEST_BRIDGE_VERSION,
    type,
    ...rest,
  } as Extract<GuestToHostMessage, { type: T }>;
}

export function hostMsg<T extends HostToGuestMessage['type']>(
  type: T,
  rest: Omit<Extract<HostToGuestMessage, { type: T }>, 'channel' | 'version' | 'type'>,
): Extract<HostToGuestMessage, { type: T }> {
  return {
    channel: GUEST_BRIDGE_CHANNEL,
    version: GUEST_BRIDGE_VERSION,
    type,
    ...rest,
  } as Extract<HostToGuestMessage, { type: T }>;
}
