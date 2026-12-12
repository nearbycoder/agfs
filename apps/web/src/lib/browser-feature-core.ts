import { JsonNumber, utf8Bytes, type JsonValue } from "./json-tools";

export const FEATURE_BYTES = 262144;
export { utf8Bytes };
const encoder = new TextEncoder();

export function boundedText(text: string, label = "Input") {
  if (text.length > FEATURE_BYTES || (text.length > 87381 && encoder.encode(text).length > FEATURE_BYTES))
    throw new Error(`${label} exceeds 256 KiB. Use a smaller selection.`);
  return text;
}

export function workBudget(limit = 500000) {
  let remaining = limit;
  return (amount = 1) => {
    if ((remaining -= amount) < 0) throw new Error("Preview work limit reached. Use fewer records, rules, or operations.");
  };
}
export type Budget = ReturnType<typeof workBudget>;

export function jsonStringBytes(text: string) {
  let bytes = 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) bytes += 2;
    else if (c < 32) bytes += 6;
    else if (c < 128) bytes += 1;
    else if (c < 2048) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else if (c >= 0xd800 && c <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}

type ReportValue = null | boolean | number | string | ReportValue[] | { [key: string]: ReportValue };

export function reportWriter(limit = FEATURE_BYTES) {
  const chunks: string[] = [];
  let bytes = 0;
  const charge = (n: number) => {
    if (n > limit - bytes) throw new Error("Output exceeds 256 KiB. Use fewer records or fields.");
    bytes += n;
  };
  const ascii = (t: string) => { charge(t.length); chunks.push(t); };
  const raw = (t: string) => { charge(utf8Bytes(t)); chunks.push(t); };
  const string = (t: string) => { charge(jsonStringBytes(t)); chunks.push(JSON.stringify(t)); };
  const json = (v: ReportValue, depth = 0) => {
    if (depth > 40) throw new Error("Report exceeds 40 nesting levels.");
    if (typeof v === "string") string(v);
    else if (Array.isArray(v)) {
      ascii("[");
      for (let i = 0; i < v.length; i++) { if (i) ascii(","); json(v[i], depth + 1); }
      ascii("]");
    } else if (v !== null && typeof v === "object") {
      ascii("{");
      const keys = Object.keys(v);
      for (let i = 0; i < keys.length; i++) { if (i) ascii(","); string(keys[i]); ascii(":"); json(v[keys[i]], depth + 1); }
      ascii("}");
    } else ascii(JSON.stringify(v));
  };
  return { raw, string, json, get bytes() { return bytes; }, finish: () => chunks.join("") };
}

export function reportArray() {
  const writer = reportWriter();
  writer.raw("[");
  let count = 0;
  return {
    push(v: ReportValue) { if (count++) writer.raw(","); writer.json(v); },
    finish() { writer.raw("]"); return writer.finish(); },
  };
}

export const isObject = (v: JsonValue): v is Record<string, JsonValue> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof JsonNumber);

const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
export function decimal(raw: string) {
  if (raw.length > 1024 || !DECIMAL_RE.test(raw))
    throw new Error("Use decimal numbers with at most 1,024 characters; blanks and non-finite values are not numbers.");
  const neg = raw.charCodeAt(0) === 45, body = neg ? raw.slice(1) : raw;
  let eIdx = body.indexOf("e");
  if (eIdx < 0) eIdx = body.indexOf("E");
  const mantissa = eIdx < 0 ? body : body.slice(0, eIdx), exp = eIdx < 0 ? "0" : body.slice(eIdx + 1);
  const dot = mantissa.indexOf("."), frac = dot >= 0 ? mantissa.length - dot - 1 : 0;
  const rawDigits = dot >= 0 ? mantissa.slice(0, dot) + mantissa.slice(dot + 1) : mantissa;
  let s = 0, e = rawDigits.length;
  while (s < e && rawDigits.charCodeAt(s) === 48) s++;
  if (s === e) return { sign: 0, digits: "0", scale: 0n, fast: 0 as number | null };
  while (e > s && rawDigits.charCodeAt(e - 1) === 48) e--;
  const digits = rawDigits.slice(s, e), expNum = Number(exp);
  const scale = BigInt(exp) - BigInt(frac) + BigInt(rawDigits.length - e);
  const fast = digits.length <= 15 && Math.abs(expNum) <= 200 && frac <= 15 ? Number(raw) : null;
  return { sign: neg ? -1 : 1, digits, scale, fast };
}
export type Decimal = ReturnType<typeof decimal>;
export function compareDecimal(a: Decimal, b: Decimal) {
  if (a.fast !== null && b.fast !== null) return a.fast < b.fast ? -1 : a.fast > b.fast ? 1 : 0;
  if (a.sign !== b.sign) return a.sign - b.sign;
  if (!a.sign) return 0;
  const magA = a.scale + BigInt(a.digits.length), magB = b.scale + BigInt(b.digits.length);
  if (magA !== magB) return (magA < magB ? -1 : 1) * a.sign;
  const len = Math.max(a.digits.length, b.digits.length);
  const l = a.digits.padEnd(len, "0"), r = b.digits.padEnd(len, "0");
  return (l === r ? 0 : l < r ? -1 : 1) * a.sign;
}
const numberKey = (raw: string) => { const d = decimal(raw); return d.sign ? `${d.sign < 0 ? "-" : ""}${d.digits}e${d.scale}` : "0"; };

export function exactOutput(value: JsonValue, tick = workBudget(), canonical = false) {
  const chunks: string[] = [];
  let bytes = 0, nodes = 0;
  const appendAscii = (part: string) => {
    if ((bytes += part.length) > FEATURE_BYTES) throw new Error("Output exceeds 256 KiB. Use fewer records or fields.");
    chunks.push(part);
  };
  const appendString = (text: string) => {
    const n = jsonStringBytes(text);
    if (n > FEATURE_BYTES - bytes) throw new Error("Output exceeds 256 KiB. Use fewer records or fields.");
    bytes += n; chunks.push(JSON.stringify(text));
  };
  const visit = (item: JsonValue, depth: number) => {
    tick();
    if (++nodes > 10000 || depth > 40) throw new Error("Output exceeds 10,000 values or 40 nesting levels. Narrow the preview.");
    if (item instanceof JsonNumber) appendAscii(canonical ? numberKey(item.raw) : item.raw);
    else if (typeof item === "string") appendString(item);
    else if (Array.isArray(item)) {
      appendAscii("[");
      for (let i = 0; i < item.length; i++) { if (i) appendAscii(","); visit(item[i], depth + 1); }
      appendAscii("]");
    } else if (item !== null && typeof item === "object") {
      appendAscii("{");
      const keys = Object.keys(item);
      if (canonical) keys.sort();
      for (let i = 0; i < keys.length; i++) { if (i) appendAscii(","); appendString(keys[i]); appendAscii(":"); visit(item[keys[i]], depth + 1); }
      appendAscii("}");
    } else appendAscii(item === null ? "null" : item ? "true" : "false");
  };
  visit(value, 0);
  return chunks.join("");
}
export const exactKey = (value: JsonValue, tick?: Budget) => exactOutput(value, tick, true);

export type FeatureResult = { output: string; filename: string; summary: string; columns?: string[]; rows?: string[][] };
export function featureResult(output: string, filename: string, summary: string, review?: { columns: string[]; rows: string[][] }): FeatureResult {
  boundedText(output, "Output");
  return { output, filename, summary, ...review };
}
export function requireChoice(value: string, choices: readonly string[], label: string) {
  if (!choices.includes(value)) throw new Error(`Choose a valid ${label}.`);
  return value;
}
