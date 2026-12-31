// What a send to the hub became, and the sends that are safe to repeat.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { PostboxRpcError } from "./client.mjs";
import { PublishError } from "./publish_files.mjs";

export const why = (err) => (err instanceof Error ? err.message : String(err));

/** These errors come before a connection, so the hub has nothing. */
const NO_CONNECTION = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ENOENT"]);
const NO_RECEIPT = new Set(["client_timeout", "invalid_json", "socket_closed"]);
const DISK_FULL = 507;

/** Can the hub have this send, and only its receipt is lost? */
export function isLost(err) {
  const status = err?.status;
  if (Number.isInteger(status)) return status < 400 || (status >= 500 && status !== DISK_FULL);
  if (err instanceof PostboxRpcError) return NO_RECEIPT.has(err.code);
  return !(err instanceof PublishError || NO_CONNECTION.has(err?.code));
}

/**
 * One send, with an error that says what became of it. A repeat of a send that is on the hub makes a second one.
 * @template T
 * @param {string} what
 * @param {() => Promise<T>} run
 * @param {{ because?: (err: any) => string | false, after?: string }} [words] `because`: a clear reason in place of the one of the hub.
 * @returns {Promise<T>}
 */
export async function certain(what, run, { because = () => false, after = "" } = {}) {
  try {
    return await run();
  } catch (err) {
    const state = isLost(err) ? "has no receipt, so it can be there already" : "was not sent";
    const reason = (because(err) || why(err)).replace(/\.$/, "");
    throw Object.assign(new Error(`${what} ${state}: ${reason}.${after}`, { cause: err }), { code: err?.code, status: err?.status });
  }
}

/** The hub gave no answer, or it asks for a later try. */
export const isPassing = (err) => !Number.isInteger(err?.status) || err.status < 400 || err.status === 429 || err.status >= 500;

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
  } catch (first) {
    if (!isPassing(first)) throw first;
    await delay(waitMs);
    return send(key).catch((second) => { throw isLost(first) ? first : second; });
  }
}
