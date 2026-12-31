/** The questions of a form in the shape that the hub takes: each one gets an ID and what a short call leaves out. */
import { flatText } from "./render_text.mjs";

const MAX_ID = 48;
const idOf = (text) => flatText(text).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+/, "").slice(0, MAX_ID).replace(/_+$/, "");

/**
 * @param {Array<Record<string, any>>} fields
 * @returns {Array<Record<string, unknown>>}
 */
export function formFields(fields) {
  const used = new Set();
  return fields.map((raw, index) => {
    // Models send null for a value that they do not use.
    const field = Object.fromEntries(Object.entries(raw ?? {}).filter(([, value]) => value !== null && value !== undefined));
    const label = flatText(field.label);
    const fail = (why) => {
      throw new Error(`Question ${index + 1}${label ? ` ("${label.slice(0, 60)}")` : ""} ${why}`);
    };
    if (!label) fail('needs a "label": the text of the question');
    const options = [...new Set((field.options ?? []).map(flatText).filter(Boolean))];
    const type = field.type ?? (options.length ? "choice" : "text");
    if ((type === "choice" || type === "multi") && !options.length) fail('needs "options": a list of texts');
    const stem = idOf(field.id ?? label) || `q${index + 1}`;
    let id = stem;
    for (let n = 2; used.has(id); n += 1) id = `${stem}_${n}`;
    used.add(id);
    const { options: _options, ...rest } = field;
    const out = { ...rest, type, id, label, ...(type === "choice" || type === "multi" ? { options } : {}) };
    if (type === "scale") {
      Object.assign(out, { min: field.min ?? 1, max: field.max ?? 5 });
      if (!(out.min < out.max)) fail('needs a "min" that is less than its "max"');
    }
    // The hub approves only when each required question has its answer.
    return type === "confirm" ? { required: true, ...out } : out;
  });
}
