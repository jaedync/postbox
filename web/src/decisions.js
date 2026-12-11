// Drafts live only in this tab. A different user or a different request must never inherit consent.
const drafts = new Map();
const revisionOf = form => form.artifact_rev ?? form.rev ?? 1;
const kindOf = field => field.kind ?? field.type;

export function dropDrafts(id) {
  if (id == null) drafts.clear();
  else drafts.delete(id);
}

export function hasDrafts() {
  return drafts.size > 0;
}

export function saveDraft(form, values) {
  if (!form.id) return;
  const fields = new Map(form.fields.map(field => [field.id, JSON.stringify(field)]));
  drafts.set(form.id, { fields, revision: revisionOf(form), version: form.server_rev, values: { ...values } });
}

export function draftFor(form) {
  const saved = drafts.get(form.id);
  if (!saved) return { changed: false, values: {} };
  const changed = saved.revision !== revisionOf(form) || saved.version !== form.server_rev;
  if (!changed) return { changed, values: { ...saved.values } };
  const retained = form.fields.filter(field =>
    kindOf(field) !== 'confirm' && Object.hasOwn(saved.values, field.id) &&
    saved.fields.get(field.id) === JSON.stringify(field));
  return { changed, values: Object.fromEntries(retained.map(field => [field.id, saved.values[field.id]])) };
}

export function answerRows(fields, answers) {
  const rows = [];
  for (const field of fields) {
    if (!Object.hasOwn(answers, field.id)) continue;
    const raw = answers[field.id];
    if (raw == null || raw === '' || (Array.isArray(raw) && !raw.length)) continue;
    const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    if (kindOf(field) === 'confirm' && typeof raw === 'boolean') {
      values[0] = raw ? (field.statement || 'Confirm approval') : 'Decline';
    }
    rows.push({ label: field.label || field.id, values });
  }
  return rows;
}

// Summary reads can finish between the artifact and answer requests. Only the
// advertised revision can populate the cache, even if the ID stayed the same.
export function supersededLoad(before, after) {
  return before.artifact_id !== after.artifact_id || before.artifact_rev !== after.artifact_rev ||
    before.artifact_server_rev !== after.artifact_server_rev;
}

export function deliveryFor(thread) {
  const delivery = thread?.delivery;
  if (delivery?.artifact_id && thread.artifact_id && delivery.artifact_id !== thread.artifact_id) return null;
  return delivery ?? null;
}

// Delivery confirms receipt, never execution. Work status comes from the thread.
export function workStatus(thread) {
  const state = thread.record?.state;
  if (state?.phase === 'settled') return 'Thread closed';
  if (state?.phase === 'working') return (thread.owner_handle || state.owner || 'Agent') + ' is working';
  if (state?.phase === 'waiting_agent' && state.target?.agent) return 'Assigned to ' + state.target.agent;
  if (state?.phase === 'snoozed') return 'Snoozed';
  return '';
}
