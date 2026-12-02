import { AuthorityFailure, authorizeFriends, type Policy } from './transport.ts';

export const maximumPermitMs = 30_000;
export type Permit = Awaited<ReturnType<typeof requestPermit>>;

const browserClock = { wall: () => Date.now(), tick: () => performance.now() };

export function permitDeadline(clock = browserClock, maximum = maximumPermitMs) {
  // Time spent waiting for the server cannot increase the permit. Take the earliest
  // expiry so a sleep or wall-clock change cannot extend it on its own.
  const wall = clock.wall() + maximum;
  const tick = clock.tick() + maximum;
  let remaining = maximum;
  return () => {
    remaining = Math.max(0, Math.min(remaining, wall - clock.wall(), tick - clock.tick()));
    return remaining;
  };
}

export const expiredPermit = () => new AuthorityFailure('请重新核对 Friends 会话。', false);

export async function requestPermit(policy: Policy, signal: AbortSignal) {
  const remaining = permitDeadline();
  const binding = await authorizeFriends(policy, signal);
  signal.throwIfAborted();
  if (!remaining()) throw expiredPermit();
  return { binding, remaining };
}
