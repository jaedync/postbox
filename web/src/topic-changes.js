// The page loads these fields for one topic and keeps them itself (THREADS_LOADED in state.js).
const DETAILS = new Set(['artifact', 'messages', 'events', 'reads', 'participants']);
const rowDiffers = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
  .some(key => !DETAILS.has(key) && a[key] !== b[key]);

/**
 * A list can answer after the page changed a topic: the reader snoozed it, or a link opened a new
 * one. The page keeps its own version of that topic until a list that started after the change.
 */
export function createTopicChanges() {
  // Topic id → the newest list that had started at the last change of the topic.
  const changes = new Map();
  return {
    /** Compares the topics before and after an action that did not come from a list. */
    note(before, after, newestList) {
      const gone = new Map(before.map(topic => [topic.id, topic]));
      for (const topic of after) {
        const old = gone.get(topic.id);
        gone.delete(topic.id);
        if (topic !== old && (!old || rowDiffers(old, topic))) changes.set(topic.id, newestList);
      }
      for (const id of gone.keys()) changes.set(id, newestList);
    },
    /** The topics to show for the rows of `list`. `kept`: a later list must confirm some of them. */
    merge(rows, list, shown) {
      for (const [id, newestList] of changes) if (newestList < list) changes.delete(id);
      if (!changes.size) return { threads: rows, kept: false };
      const own = shown.filter(topic => changes.has(topic.id));
      return { threads: [...own, ...rows.filter(topic => !changes.has(topic.id))], kept: true };
    },
    clear: () => changes.clear(),
  };
}
