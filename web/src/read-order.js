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
