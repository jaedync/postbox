/**
 * Pure `/inbox` GTD TUI state machine, deterministic renderer, and Pi overlay adapter.
 *
 * Closed view union:
 * - BucketList
 * - ThreadDetail { threadId, scrollOffset }
 * - ComposeReply { threadId, draft }
 * - SnoozePicker { threadId, selectedPresetIndex }
 */

export const BUCKETS = Object.freeze(["inbox", "working", "snoozed", "settled"]);

export const SNOOZE_PRESETS = Object.freeze([
  Object.freeze({ label: "15 minutes", seconds: 900 }),
  Object.freeze({ label: "1 hour", seconds: 3600 }),
  Object.freeze({ label: "4 hours", seconds: 14_400 }),
  Object.freeze({ label: "Tomorrow (24h)", seconds: 86_400 }),
]);

/**
 * Map a Postbox thread phase into one of the four GTD buckets.
 * @param {string | undefined | null} phase
 * @returns {"inbox" | "working" | "snoozed" | "settled"}
 */
export function bucketForPhase(phase) {
  switch (phase) {
    case "working":
      return "working";
    case "snoozed":
      return "snoozed";
    case "settled":
      return "settled";
    case "inbox":
    case "waiting_agent":
    default:
      return "inbox";
  }
}

/**
 * Return threads belonging to a GTD bucket.
 * @param {readonly object[]} threads
 * @param {"inbox" | "working" | "snoozed" | "settled"} bucket
 */
export function threadsInBucket(threads, bucket) {
  return threads.filter((t) => bucketForPhase(t?.record?.state?.phase) === bucket);
}

/**
 * Create the initial `/inbox` TUI state.
 * @param {readonly object[]} [threads]
 */
export function createInboxTuiState(threads = []) {
  return Object.freeze({
    viewState: Object.freeze({ view: "BucketList" }),
    activeBucket: "inbox",
    selectedIndex: 0,
    threads: Object.freeze([...threads]),
    statusMessage: null,
  });
}

function clampIndex(index, length) {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

function selectedThread(state) {
  const list = threadsInBucket(state.threads, state.activeBucket);
  if (list.length === 0) return null;
  return list[clampIndex(state.selectedIndex, list.length)] ?? null;
}

function switchBucket(state, bucket) {
  const list = threadsInBucket(state.threads, bucket);
  return Object.freeze({
    ...state,
    viewState: Object.freeze({ view: "BucketList" }),
    activeBucket: bucket,
    selectedIndex: clampIndex(0, list.length),
    statusMessage: null,
  });
}

function reduceBucketListKey(state, key) {
  const items = threadsInBucket(state.threads, state.activeBucket);
  const current = selectedThread(state);

  if (key === "j" || key === "ArrowDown") {
    return {
      state: Object.freeze({ ...state, selectedIndex: clampIndex(state.selectedIndex + 1, items.length) }),
      effects: [],
    };
  }
  if (key === "k" || key === "ArrowUp") {
    return {
      state: Object.freeze({ ...state, selectedIndex: clampIndex(state.selectedIndex - 1, items.length) }),
      effects: [],
    };
  }
  if (key === "Tab") {
    const nextIdx = (BUCKETS.indexOf(state.activeBucket) + 1) % BUCKETS.length;
    return { state: switchBucket(state, BUCKETS[nextIdx]), effects: [] };
  }
  if (key === "ShiftTab") {
    const prevIdx = (BUCKETS.indexOf(state.activeBucket) - 1 + BUCKETS.length) % BUCKETS.length;
    return { state: switchBucket(state, BUCKETS[prevIdx]), effects: [] };
  }
  if (key === "1" || key === "2" || key === "3" || key === "4") {
    return { state: switchBucket(state, BUCKETS[Number(key) - 1]), effects: [] };
  }
  if (key === "q" || key === "Escape") {
    return { state, effects: [{ type: "Close" }] };
  }
  if (!current) {
    return { state, effects: [] };
  }
  if (key === "Enter") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ThreadDetail", threadId: current.id, scrollOffset: 0 }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  if (key === "c") {
    return { state, effects: [{ type: "ClaimThread", threadId: current.id }] };
  }
  if (key === "e") {
    return { state, effects: [{ type: "SettleThread", threadId: current.id }] };
  }
  if (key === "s") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "SnoozePicker", threadId: current.id, selectedPresetIndex: 0 }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  if (key === "r") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ComposeReply", threadId: current.id, draft: "" }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  return { state, effects: [] };
}

function reduceThreadDetailKey(state, key) {
  const { threadId, scrollOffset } = state.viewState;
  if (key === "q" || key === "Escape") {
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [],
    };
  }
  if (key === "j" || key === "ArrowDown") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: scrollOffset + 1 }),
      }),
      effects: [],
    };
  }
  if (key === "k" || key === "ArrowUp") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: Math.max(0, scrollOffset - 1) }),
      }),
      effects: [],
    };
  }
  if (key === "c") {
    return { state, effects: [{ type: "ClaimThread", threadId }] };
  }
  if (key === "e") {
    return { state, effects: [{ type: "SettleThread", threadId }] };
  }
  if (key === "s") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "SnoozePicker", threadId, selectedPresetIndex: 0 }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  if (key === "r") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ComposeReply", threadId, draft: "" }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  return { state, effects: [] };
}

function reduceComposeReplyKey(state, key) {
  const { threadId, draft } = state.viewState;
  if (key === "Escape") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: 0 }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  if (key === "Enter") {
    const trimmed = draft.trim();
    if (trimmed.length === 0) {
      return {
        state: Object.freeze({ ...state, statusMessage: "Reply cannot be empty." }),
        effects: [],
      };
    }
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: 0 }),
        statusMessage: null,
      }),
      effects: [{ type: "SubmitReply", threadId, body: trimmed }],
    };
  }
  if (key === "Backspace") {
    const chars = Array.from(draft);
    chars.pop();
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ComposeReply", threadId, draft: chars.join("") }),
      }),
      effects: [],
    };
  }
  if (key.length === 1 && key >= " " && key <= "~") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ComposeReply", threadId, draft: draft + key }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  return { state, effects: [] };
}

function reduceSnoozePickerKey(state, key) {
  const { threadId, selectedPresetIndex } = state.viewState;
  if (key === "q" || key === "Escape") {
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [],
    };
  }
  if (key === "j" || key === "ArrowDown") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({
          view: "SnoozePicker",
          threadId,
          selectedPresetIndex: clampIndex(selectedPresetIndex + 1, SNOOZE_PRESETS.length),
        }),
      }),
      effects: [],
    };
  }
  if (key === "k" || key === "ArrowUp") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({
          view: "SnoozePicker",
          threadId,
          selectedPresetIndex: clampIndex(selectedPresetIndex - 1, SNOOZE_PRESETS.length),
        }),
      }),
      effects: [],
    };
  }
  if (key === "1" || key === "2" || key === "3" || key === "4") {
    const idx = clampIndex(Number(key) - 1, SNOOZE_PRESETS.length);
    const preset = SNOOZE_PRESETS[idx];
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [{ type: "SnoozeThread", threadId, durationSeconds: preset.seconds }],
    };
  }
  if (key === "Enter") {
    const preset = SNOOZE_PRESETS[clampIndex(selectedPresetIndex, SNOOZE_PRESETS.length)];
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [{ type: "SnoozeThread", threadId, durationSeconds: preset.seconds }],
    };
  }
  return { state, effects: [] };
}

/**
 * Single pure transition function for `/inbox` GTD TUI state.
 * @param {object} state
 * @param {object} action
 * @returns {{ state: object, effects: object[] }}
 */
export function reduceInboxTui(state, action) {
  if (!action || typeof action !== "object") {
    return { state, effects: [] };
  }

  switch (action.type) {
    case "ThreadsLoaded": {
      const threads = Object.freeze([...(action.threads ?? [])]);
      const items = threadsInBucket(threads, state.activeBucket);
      return {
        state: Object.freeze({
          ...state,
          threads,
          selectedIndex: clampIndex(state.selectedIndex, items.length),
        }),
        effects: [],
      };
    }
    case "ActionCompleted":
      return {
        state: Object.freeze({ ...state, statusMessage: String(action.message ?? "Done.") }),
        effects: [],
      };
    case "ActionFailed":
      return {
        state: Object.freeze({ ...state, statusMessage: `Error: ${String(action.error ?? "failed")}` }),
        effects: [],
      };
    case "Key": {
      const key = String(action.key ?? "");
      switch (state.viewState.view) {
        case "BucketList":
          return reduceBucketListKey(state, key);
        case "ThreadDetail":
          return reduceThreadDetailKey(state, key);
        case "ComposeReply":
          return reduceComposeReplyKey(state, key);
        case "SnoozePicker":
          return reduceSnoozePickerKey(state, key);
        default:
          return { state, effects: [] };
      }
    }
    default:
      return { state, effects: [] };
  }
}

function clipLine(text, width) {
  const clean = String(text).replace(/[\r\n]/g, " ");
  if (clean.length <= width) return clean;
  if (width <= 1) return clean.slice(0, width);
  return `${clean.slice(0, width - 1)}…`;
}

function bucketDisplayName(bucket) {
  return bucket === "settled" ? "done" : bucket;
}

function bucketTabLabel(bucket, count, active) {
  const label = bucketDisplayName(bucket);
  const text = bucket === "inbox" ? `inbox (${count} to zero)` : `${label} (${count})`;
  return active ? `[${text}]` : text;
}

function renderHeader(state, width) {
  const counts = {
    inbox: threadsInBucket(state.threads, "inbox").length,
    working: threadsInBucket(state.threads, "working").length,
    snoozed: threadsInBucket(state.threads, "snoozed").length,
    settled: threadsInBucket(state.threads, "settled").length,
  };
  const full = BUCKETS.map((b) => bucketTabLabel(b, counts[b], b === state.activeBucket)).join("  ");
  if (full.length <= width) {
    return full;
  }
  const activeTab = bucketTabLabel(state.activeBucket, counts[state.activeBucket], true);
  return clipLine(activeTab, width);
}

function renderFooter(viewState) {
  switch (viewState.view) {
    case "BucketList":
      return "j/k move  Tab/1-4 bucket  Enter open  c claim  s snooze  e done  r reply  q close";
    case "ThreadDetail":
      return "j/k scroll  c claim  s snooze  e done  r reply  Esc back";
    case "ComposeReply":
      return "Type reply  Enter send  Backspace delete  Esc cancel";
    case "SnoozePicker":
      return "j/k select  1-4 quick pick  Enter confirm  Esc cancel";
    default:
      return "q close";
  }
}

function findThreadById(threads, threadId) {
  return threads.find((t) => t.id === threadId) ?? null;
}

function describePhase(record) {
  const st = record?.state;
  if (!st) return "unknown";
  if (st.phase === "working") return `working (owner: ${st.owner}, lease_until: ${st.lease_until})`;
  if (st.phase === "waiting_agent") {
    const target = typeof st.target === "string" ? st.target : st.target?.agent ?? "any";
    return `waiting_agent (target: ${target})`;
  }
  if (st.phase === "snoozed") return `snoozed (wake_at: ${st.wake_at})`;
  if (st.phase === "settled") return "done";
  return st.phase;
}

/**
 * Pure deterministic renderer for the `/inbox` GTD TUI.
 * Guarantees `lines.length <= height` and every `line.length <= width`.
 *
 * @param {object} state
 * @param {number} width
 * @param {number} height
 * @returns {string[]}
 */
export function renderInboxTui(state, width, height) {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));

  const header = renderHeader(state, safeWidth);
  const footer = renderFooter(state.viewState);
  const hasDivider = safeHeight >= 4;
  const hasStatus = Boolean(state.statusMessage) && safeHeight >= 5;
  const chromeRows = 1 + (hasDivider ? 1 : 0) + (hasStatus ? 1 : 0) + (safeHeight >= 2 ? 1 : 0);
  const bodyHeight = Math.max(0, safeHeight - chromeRows);

  /** @type {string[]} */
  const body = [];

  if (state.viewState.view === "BucketList") {
    const items = threadsInBucket(state.threads, state.activeBucket);
    if (items.length === 0) {
      if (state.activeBucket === "inbox") {
        body.push("Inbox is clear (0 to zero).");
      } else {
        body.push(`No threads in ${bucketDisplayName(state.activeBucket)}.`);
      }
    } else if (bodyHeight > 0) {
      const idx = clampIndex(state.selectedIndex, items.length);
      const start = Math.max(0, Math.min(idx - Math.floor(bodyHeight / 2), items.length - bodyHeight));
      const slice = items.slice(start, start + bodyHeight);
      for (let i = 0; i < slice.length; i += 1) {
        const item = slice[i];
        const marker = start + i === idx ? ">" : " ";
        const approvalTag = item?.record?.approval?.pending ? " [approval]" : "";
        body.push(`${marker} ${item.slug}${approvalTag} - ${item.title}`);
      }
    }
  } else if (state.viewState.view === "ThreadDetail") {
    const thread = findThreadById(state.threads, state.viewState.threadId);
    const detailLines = thread
      ? [
          `Title: ${thread.title}`,
          `Slug: ${thread.slug}`,
          `ID: ${thread.id}`,
          `Phase: ${describePhase(thread.record)}`,
          `Approval: ${thread.record?.approval?.pending ? "pending human approval" : thread.record?.approval?.approved_by ?? "none"}`,
        ]
      : ["Thread not found."];
    const offset = clampIndex(state.viewState.scrollOffset, detailLines.length);
    for (const line of detailLines.slice(offset, offset + bodyHeight)) {
      body.push(line);
    }
  } else if (state.viewState.view === "ComposeReply") {
    const thread = findThreadById(state.threads, state.viewState.threadId);
    const label = thread ? thread.slug : state.viewState.threadId;
    body.push(`Reply to ${label}:`);
    body.push(`> ${state.viewState.draft}_`);
  } else if (state.viewState.view === "SnoozePicker") {
    const thread = findThreadById(state.threads, state.viewState.threadId);
    const label = thread ? thread.slug : state.viewState.threadId;
    body.push(`Snooze ${label} for:`);
    for (let i = 0; i < SNOOZE_PRESETS.length; i += 1) {
      const marker = i === state.viewState.selectedPresetIndex ? ">" : " ";
      body.push(`${marker} ${i + 1}. ${SNOOZE_PRESETS[i].label}`);
    }
  }

  /** @type {string[]} */
  const lines = [header];
  if (hasDivider) {
    lines.push("-".repeat(safeWidth));
  }
  for (let i = 0; i < bodyHeight; i += 1) {
    if (i < body.length) {
      lines.push(body[i]);
    }
  }
  if (hasStatus) {
    lines.push(state.statusMessage);
  }
  if (safeHeight >= 2) {
    lines.push(footer);
  }

  return lines.slice(0, safeHeight).map((line) => clipLine(line, safeWidth));
}

/**
 * Convert raw terminal key input into normalized TUI keys.
 * @param {string} data
 */
export function normalizeTerminalKey(data) {
  if (data === "\r" || data === "\n") return "Enter";
  if (data === "\t") return "Tab";
  if (data === "\x1b[Z") return "ShiftTab";
  if (data === "\x1b") return "Escape";
  if (data === "\x1b[A") return "ArrowUp";
  if (data === "\x1b[B") return "ArrowDown";
  if (data === "\x7f" || data === "\b") return "Backspace";
  return data;
}

/**
 * Open the `/inbox` GTD overlay inside Pi's TUI (`ctx.ui.custom`), with plain
 * text fallback when running without an interactive TUI.
 *
 * @param {{ custom?: Function, notify?: Function } | undefined} ui
 * @param {import("./client.d.ts").PostboxClient} client
 * @param {{ height?: number }} [options]
 */
export async function openInboxOverlay(ui, client, options = {}) {
  let initialThreads = [];
  let loadError = null;
  try {
    initialThreads = await client.listThreads();
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
  }

  let state = createInboxTuiState(initialThreads);
  if (loadError) {
    state = reduceInboxTui(state, { type: "ActionFailed", error: loadError }).state;
  }

  if (!ui || typeof ui.custom !== "function") {
    const text = renderInboxTui(state, 80, options.height ?? 18).join("\n");
    ui?.notify?.(text, loadError ? "warning" : "info");
    return state;
  }

  await ui.custom(
    (tui, _theme, _keybindings, done) => {
      const runEffect = async (effect) => {
        try {
          if (effect.type === "Close") {
            done(undefined);
            return;
          }
          if (effect.type === "ClaimThread") {
            await client.sendCommand(effect.threadId, { action: "claim" });
            state = reduceInboxTui(state, { type: "ActionCompleted", message: "Thread claimed." }).state;
          } else if (effect.type === "SettleThread") {
            await client.sendCommand(effect.threadId, { action: "settle" });
            state = reduceInboxTui(state, { type: "ActionCompleted", message: "Thread marked done." }).state;
          } else if (effect.type === "SnoozeThread") {
            const wakeAt = Math.floor(Date.now() / 1000) + effect.durationSeconds;
            await client.sendCommand(effect.threadId, { action: "snooze", wake_at: wakeAt });
            state = reduceInboxTui(state, { type: "ActionCompleted", message: "Thread snoozed." }).state;
          } else if (effect.type === "SubmitReply") {
            await client.postMessage(effect.threadId, { kind: "message", body: effect.body });
            state = reduceInboxTui(state, { type: "ActionCompleted", message: "Reply posted." }).state;
          }
          const refreshed = await client.listThreads();
          state = reduceInboxTui(state, { type: "ThreadsLoaded", threads: refreshed }).state;
        } catch (err) {
          state = reduceInboxTui(state, {
            type: "ActionFailed",
            error: err instanceof Error ? err.message : String(err),
          }).state;
        }
        tui?.requestRender?.();
      };

      return {
        render(width) {
          const rows = options.height ?? (tui?.terminal?.rows ? Math.min(24, Math.max(8, tui.terminal.rows - 4)) : 18);
          return renderInboxTui(state, width, rows);
        },
        handleInput(data) {
          const key = normalizeTerminalKey(data);
          const next = reduceInboxTui(state, { type: "Key", key });
          state = next.state;
          for (const effect of next.effects) {
            void runEffect(effect);
          }
          tui?.requestRender?.();
        },
        invalidate() {},
      };
    },
    { overlay: true },
  );

  return state;
}
