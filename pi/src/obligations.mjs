/**
 * What this session owes to other agents, from the events that reached it. `message` pays it back: the agent says only
 * who gets the text. Each record has one closed lifecycle, changed only by `next*`:
 *
 *   ask    (none) --asked--> Open --answered, or the hub no longer knows it--> (none)
 *   post   (none) --an agent posts to this session--> Owed --this session posts on the thread--> (none)
 *   work   (none) --handoff, or a post for several agents--> Offered --claim--> Mine | Theirs --offered again--> Offered
 */
import { flatText } from "./render_text.mjs";

/** Threads and asks kept. The oldest one goes first. */
const MAX_KEPT = 500;
const text = (value) => (typeof value === "string" && value ? value : null);
const shortKey = (raw) => flatText(raw).split("::").pop();

/** @param {"Offered" | "Mine" | "Theirs" | undefined} work @param {"offer" | "taken" | "refused"} event */
export function nextWork(work, event) {
  if (event === "offer") return "Offered";
  if (work === undefined) return undefined;
  return event === "taken" ? "Mine" : "Theirs";
}

export function createObligations() {
  /** @type {Map<string, { id: string, address: string, handle: string | null, text: string }>} */
  const asks = new Map();
  /** @type {Map<string, Set<string>>} The names to wake with the next post on a thread. */
  const owed = new Map();
  /** @type {Map<string, "Offered" | "Mine" | "Theirs">} */
  const work = new Map();
  const keep = (map, key, value) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_KEPT) map.delete(map.keys().next().value);
  };

  return {
    /** An event that reached this session. The same event can come two times. */
    note(ev) {
      const thread = text(ev?.thread_id);
      if (ev?.kind === "peer_message" && text(ev.ask_id) && text(ev.from)) {
        keep(asks, ev.ask_id, { id: ev.ask_id, address: shortKey(ev.from), handle: text(ev.from_handle), text: flatText(ev.text) });
      }
      if (!thread || (ev.kind !== "thread_reply" && ev.kind !== "thread_state_changed")) return;
      const sender = text(ev.actor_handle) ?? (text(ev.actor) && shortKey(ev.actor));
      if (ev.via !== "human" && sender) keep(owed, thread, new Set([...(owed.get(thread) ?? []), sender]));
      const shared = Array.isArray(ev.notified) && ev.notified.length > 1;
      if (ev.kind === "thread_state_changed" || shared) keep(work, thread, nextWork(work.get(thread), "offer"));
    },
    /** The open asks that a name means: the ID of one, or the address, short name or handle of the agent that asked. */
    asksNamed(raw) {
      const name = raw.trim().replace(/^@/, "").toLowerCase();
      const one = asks.get(name);
      return one ? [one] : [...asks.values()].filter(({ address, handle }) => [address, address.split("@")[0], handle].some((own) => own?.toLowerCase() === name));
    },
    /** The open asks of one session, oldest first. */
    asksOf: (session) => [...asks.values()].filter((ask) => ask.address === session.address || (ask.handle !== null && ask.handle === session.handle)),
    closeAsk: (id) => asks.delete(id),
    owedOn: (thread) => [...(owed.get(thread) ?? [])],
    pay: (thread) => owed.delete(thread),
    work: (thread) => work.get(thread),
    claimed(thread, event) {
      const next = nextWork(work.get(thread), event);
      if (next) keep(work, thread, next);
    },
    clear() {
      asks.clear();
      owed.clear();
      work.clear();
    },
  };
}
