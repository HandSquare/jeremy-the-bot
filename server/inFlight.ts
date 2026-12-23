import { SlackMessageEvent } from './types';

// Work started by commands that's still running, keyed by its promise, with
// the thread to apologize in if a deploy kills it.
const inFlight = new Map<
  Promise<unknown>,
  { channel: string; threadTs: string }
>();

// Registers work so a graceful shutdown can wait for it. Returns the same
// promise so callers can keep awaiting (or not) exactly as before.
export const track = <T>(
  event: SlackMessageEvent,
  work: Promise<T> | T
): Promise<T> | T => {
  if (!(work instanceof Promise)) return work;
  inFlight.set(work, {
    channel: event.channel,
    threadTs: event.thread_ts || event.ts,
  });
  const done = () => inFlight.delete(work);
  work.then(done, done);
  return work;
};

// Polling interval while draining.
const DRAIN_POLL_MS = 500;

// Resolves once nothing is running or the deadline passes; returns whatever
// is still running.
export const waitForInFlight = async (
  timeoutMs: number
): Promise<{ channel: string; threadTs: string }[]> => {
  const deadline = Date.now() + timeoutMs;
  while (inFlight.size && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, DRAIN_POLL_MS));
  }
  return [...inFlight.values()];
};
