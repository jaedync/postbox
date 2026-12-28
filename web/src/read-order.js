/**
 * Keeps the answers of one kind of read in order. Each live event starts a read, so on a busy hub a
 * new read can start before the last one answers. An answer counts until a newer one has shown.
 */
export function createReadOrder() {
  let started = 0;
  // Every read up to this one has shown or is out of date.
  let shown = 0;
  return {
    start() {
      const read = ++started;
      return {
        number: read,
        isCurrent: () => read > shown,
        isNewest: () => read === started && read > shown,
        /** True when the caller must show this answer. */
        show() {
          if (read <= shown) return false;
          shown = read;
          return true;
        },
      };
    },
    /** The number of the newest read. */
    newest: () => started,
    /** The running reads are from before a change. True when one ran, so that a new read must follow. */
    discard() {
      const running = started > shown;
      shown = started;
      return running;
    },
  };
}

const RETRY_FIRST_MS = 2000;
const RETRY_LONGEST_MS = 60_000;

/**
 * The retry of a list that failed: Idle, Waiting (for its timer) or Asking (a list request runs).
 * `failures` counts the failures in a row.
 */
export function transitionListRetry(retry, event) {
  switch (event) {
    case 'STARTED': return { tag: 'Asking', failures: retry.failures };
    case 'FAILED': return retry.tag === 'Waiting' ? retry : { tag: 'Waiting', failures: retry.failures + 1 };
    case 'STOPPED': return { tag: 'Idle', failures: 0 };
    default: throw new Error(`Unknown list retry event: ${event}`);
  }
}

/** Reads a failed list again while no event asks for it. One timer waits at most. */
export function createListRetry({
  run,
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
}) {
  let retry = { tag: 'Idle', failures: 0 };
  let timer = null;
  const move = (event) => {
    const next = transitionListRetry(retry, event);
    if (next === retry) return;
    if (timer !== null) clearTimer(timer);
    timer = null;
    retry = next;
    if (retry.tag !== 'Waiting') return;
    timer = setTimer(() => {
      timer = null;
      move('STARTED');
      run();
    }, Math.min(RETRY_FIRST_MS * 2 ** (retry.failures - 1), RETRY_LONGEST_MS));
  };
  return {
    started: () => move('STARTED'),
    failed: () => move('FAILED'),
    stop: () => move('STOPPED'),
  };
}
