/**
 * How long one call to a code host may take before it is abandoned.
 *
 * Long enough for a large diff or a slow Enterprise instance, short enough that
 * a host that stopped answering fails the review with a reason instead of
 * holding a worker, a check run spinning "in progress", and the queue behind
 * it, forever. The model providers have always had their own timeouts; the
 * host clients had none.
 */
export const HOST_TIMEOUT_MS = 30_000;

/**
 * A fetch that gives up after `ms`, unless the caller passed its own signal.
 */
export function timedFetch(impl: typeof fetch, ms = HOST_TIMEOUT_MS): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    impl(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) })) as typeof fetch;
}

/**
 * The same, for a call to Cavix's own control-plane. Longer, because a free host
 * that has gone to sleep takes the better part of a minute to answer its first
 * request, and the answer is worth having.
 */
export const CONTROL_PLANE_TIMEOUT_MS = 60_000;
