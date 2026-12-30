// Sends to the hub that are safe to repeat.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

/** The hub gave no answer, or it asks for a later try. */
export const isPassing = (err) => !Number.isInteger(err?.status) || err.status === 429 || err.status >= 500;

/**
 * The hub makes one thread or post for each key. So a lost answer is no reason for an agent to do the work again.
 * @template T
 * @param {(key: string) => Promise<T>} send
 * @returns {Promise<T>}
 */
export async function sendOneTime(send, waitMs = 1000) {
  const key = randomUUID();
  try {
    return await send(key);
  } catch (err) {
    if (!isPassing(err)) throw err;
  }
  await delay(waitMs);
  return send(key);
}
