/**
 * The fields of a form, as an agent writes them, in the shape that the hub takes. Models know several form formats, and
 * a refused one costs a call, so the common words of those formats work too.
 */
import { flatText } from "./render_text.mjs";

const TYPES = {
  choice: "choice", radio: "choice", select: "choice", single: "choice", dropdown: "choice", enum: "choice",
  multi: "multi", multiselect: "multi", checkboxes: "multi", checkbox: "multi", multiple: "multi",
  scale: "scale", slider: "scale", range: "scale", rating: "scale", number: "scale",
  text: "text", textarea: "text", string: "text", input: "text",
  confirm: "confirm", approval: "confirm",
  boolean: "yesno", bool: "yesno", yesno: "yesno",
};
export const FIELD_TYPES = ["choice", "multi", "scale", "text", "confirm"];
const MAX_ID = 48;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const firstText = (...values) => values.map((value) => (typeof value === "number" ? String(value) : flatText(value))).find(Boolean);

function optionText(option) {
  if (!isRecord(option)) return firstText(option);
  const label = firstText(option.label, option.title, option.text, option.value, option.id);
  const more = firstText(option.description);
  return label && more ? `${label}: ${more}` : label;
}

function fieldType(field, options, fail) {
  const word = flatText(field.type ?? field.kind).toLowerCase().replace(/[^a-z]/g, "");
  if (!word) return options.length ? "choice" : Number.isFinite(field.min) && Number.isFinite(field.max) ? "scale" : "text";
  const type = Object.hasOwn(TYPES, word) ? TYPES[word] : fail(`has the type "${word.slice(0, 40)}": use ${FIELD_TYPES.join(", ")}`);
  if (type === "multi" && word === "checkbox" && !options.length) return "confirm";
  return type === "yesno" && options.length ? "choice" : type;
}

/**
 * @param {unknown} raw
 * @returns {Array<Record<string, unknown>>}
 */
export function formFields(raw) {
  const given = typeof raw === "string" ? parseList(raw) : raw;
  const list = isRecord(given) ? Object.entries(given).map(([id, field]) => (isRecord(field) ? { id, ...field } : { id, label: field })) : given;
  if (!Array.isArray(list) || !list.length) throw new Error('"fields" must be a list of questions, such as [{ label: "Ship it?", options: ["Yes", "No"] }]');
  const used = new Set();
  return list.map((entry, index) => {
    const field = isRecord(entry) ? entry : { label: entry };
    const label = firstText(field.label, field.question, field.title, field.prompt, field.name, field.id);
    const fail = (why) => {
      throw new Error(`Question ${index + 1}${label ? ` ("${label.slice(0, 60)}")` : ""} ${why}`);
    };
    if (!label) fail("needs a \"label\": the text of the question");
    const options = (Array.isArray(field.options ?? field.choices) ? field.options ?? field.choices : []).map(optionText).filter(Boolean);
    const type = fieldType(field, options, fail);
    if ((type === "choice" || type === "multi") && !options.length) fail("needs \"options\": a list of texts");
    const stem = (firstText(field.id, field.name) ?? label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+/, "").slice(0, MAX_ID).replace(/_+$/, "") || `q${index + 1}`;
    let id = stem;
    for (let n = 2; used.has(id); n += 1) id = `${stem}_${n}`;
    used.add(id);
    const out = { type: type === "yesno" ? "choice" : type, id, label };
    for (const key of ["description", "media", "required", "statement"]) if (field[key] !== undefined && field[key] !== null) out[key] = field[key];
    if (type === "yesno") out.options = ["Yes", "No"];
    if (type === "choice" || type === "multi") out.options = [...new Set(options)];
    if (type === "scale") {
      for (const [key, value] of [["min", 1], ["max", 5]]) out[key] = Number.isFinite(field[key]) ? field[key] : value;
      if (out.min >= out.max) fail("needs a \"min\" that is less than its \"max\"");
      for (const key of ["step", "min_label", "max_label"]) if (field[key] !== undefined) out[key] = field[key];
    }
    return out;
  });
}

function parseList(raw) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) return null; // The caller names the shape that works.
    throw err;
  }
}
