import { JsonNumber, jsonKind, parseExactJson, pointerSegments, resolvePointerSegments, type JsonValue } from "./json-tools";
import { boundedText, compareDecimal, decimal, exactKey, exactOutput, FEATURE_BYTES, featureResult, isObject, jsonStringBytes, reportArray, reportWriter, requireChoice, workBudget, type Budget } from "./browser-feature-core";

const LIMIT_NODES_ERR = "Output exceeds 10,000 values or 40 nesting levels. Narrow the preview.";
const LIMIT_BYTES_ERR = "Output exceeds 256 KiB. Use fewer records or fields.";
const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;
const PATCH_OPS = ["add", "remove", "replace", "test", "copy", "move"] as const;
const JSON_TYPES = ["null", "boolean", "number", "string", "array", "object"] as const;
const SCALAR_RANK: Record<string, number> = { null: 0, boolean: 1, number: 2, string: 3 };

function hasAnyKey(obj: Record<string, JsonValue>): boolean {
  for (const _ in obj) return true;
  return false;
}

function required(root: JsonValue, path: string[], tick: Budget, context = "Record") {
  tick(path.length + 1);
  const res = resolvePointerSegments(root, path);
  if (!res.found) throw new Error(`${context}: field pointer is missing. Check the pointer or input.`);
  return res.value;
}

function records(source: string) {
  const value = parseExactJson(source);
  if (!Array.isArray(value)) throw new Error("Use a JSON array of records.");
  return value;
}

function walkTree(value: JsonValue, baseDepth: number, clone: boolean, tick?: Budget): { cloned: JsonValue; nodes: number; bytes: number } {
  let nodes = 0, bytes = 0;
  const charge = (n: number) => { if ((bytes += n) > FEATURE_BYTES) throw new Error(LIMIT_BYTES_ERR); };
  const visit = (item: JsonValue, depth: number): JsonValue => {
    tick?.();
    if (depth > 40 || ++nodes > 10000) throw new Error(LIMIT_NODES_ERR);
    if (item instanceof JsonNumber) { charge(item.raw.length); return clone ? new JsonNumber(item.raw) : item; }
    if (typeof item === "string") { charge(jsonStringBytes(item)); return item; }
    if (item === null || typeof item === "boolean") { charge(item === null || item ? 4 : 5); return item; }
    if (Array.isArray(item)) {
      charge(2 + (item.length > 1 ? item.length - 1 : 0));
      if (!clone) { for (let i = 0; i < item.length; i++) visit(item[i], depth + 1); return item; }
      const out: JsonValue[] = new Array(item.length);
      for (let i = 0; i < item.length; i++) out[i] = visit(item[i], depth + 1);
      return out;
    }
    const keys = Object.keys(item);
    charge(2 + (keys.length > 1 ? keys.length - 1 : 0));
    const out: Record<string, JsonValue> = clone ? Object.create(null) : item;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      charge(jsonStringBytes(k) + 1);
      const child = visit(item[k], depth + 1);
      if (clone) out[k] = child;
    }
    return out;
  };
  return { cloned: visit(value, baseDepth), nodes, bytes };
}

export function previewJsonPatch(source: string, patchSource: string) {
  let root = parseExactJson(source);
  const operations = parseExactJson(patchSource), tick = workBudget();
  if (!Array.isArray(operations) || operations.length > 100)
    throw new Error("Use a JSON Patch array with at most 100 operations.");
  let { nodes: totalNodes, bytes: totalBytes } = walkTree(root, 0, false);

  const checkBounds = (n: number, b: number) => {
    if (n > 10000) throw new Error(LIMIT_NODES_ERR);
    if (b > FEATURE_BYTES) throw new Error(LIMIT_BYTES_ERR);
    totalNodes = n; totalBytes = b;
  };

  function edit(path: string[], mode: "add" | "remove" | "replace", value?: JsonValue, added?: { nodes: number; bytes: number }) {
    if (!path.length) {
      if (mode === "remove") throw new Error("Removing the root document is not supported: there would be no JSON output. Replace the root instead.");
      root = value!; totalNodes = added!.nodes; totalBytes = added!.bytes; return;
    }
    const parent = required(root, path.slice(0, -1), tick, "Parent"), key = path.at(-1)!;
    if (Array.isArray(parent)) {
      const append = key === "-" && mode === "add";
      if (!append && !ARRAY_INDEX_RE.test(key)) throw new Error("Array paths need canonical indices; '-' is allowed only for add.");
      const idx = append ? parent.length : Number(key);
      if (!Number.isSafeInteger(idx) || idx > parent.length || (mode !== "add" && idx === parent.length))
        throw new Error("Array index is outside the document.");
      tick(parent.length - idx + 1);
      if (mode === "add") {
        checkBounds(totalNodes + added!.nodes, totalBytes + added!.bytes + (parent.length > 0 ? 1 : 0));
        parent.splice(idx, 0, value!);
      } else if (mode === "remove") {
        const rem = walkTree(parent[idx], path.length, false);
        parent.splice(idx, 1);
        totalNodes -= rem.nodes; totalBytes -= rem.bytes + (parent.length > 0 ? 1 : 0);
      } else {
        const old = walkTree(parent[idx], path.length, false);
        checkBounds(totalNodes - old.nodes + added!.nodes, totalBytes - old.bytes + added!.bytes);
        parent[idx] = value!;
      }
    } else if (isObject(parent)) {
      const existed = Object.hasOwn(parent, key);
      if (mode !== "add" && !existed) throw new Error("Target field does not exist.");
      if (mode === "remove") {
        const rem = walkTree(parent[key], path.length, false);
        delete parent[key];
        totalNodes -= rem.nodes; totalBytes -= rem.bytes + jsonStringBytes(key) + 1 + (hasAnyKey(parent) ? 1 : 0);
      } else if (existed) {
        const old = walkTree(parent[key], path.length, false);
        checkBounds(totalNodes - old.nodes + added!.nodes, totalBytes - old.bytes + added!.bytes);
        parent[key] = value!;
      } else {
        const overhead = jsonStringBytes(key) + 1 + (hasAnyKey(parent) ? 1 : 0);
        checkBounds(totalNodes + added!.nodes, totalBytes + added!.bytes + overhead);
        parent[key] = value!;
      }
    } else throw new Error("The parent path must reference an object or array.");
  }

  operations.forEach((opObj, i) => {
    try {
      if (!isObject(opObj) || typeof opObj.op !== "string" || typeof opObj.path !== "string")
        throw new Error("Each operation needs string op and path fields.");
      const op = requireChoice(opObj.op, PATCH_OPS, "patch operation");
      const path = pointerSegments(opObj.path);
      if (op === "add" || op === "replace" || op === "test") {
        if (!Object.hasOwn(opObj, "value")) throw new Error("This operation requires a value field.");
        if (op === "test") {
          if (exactKey(required(root, path, tick), tick) !== exactKey(opObj.value, tick))
            throw new Error("Test failed. No output was produced.");
        } else {
          const { cloned, nodes, bytes } = walkTree(opObj.value, path.length, true, tick);
          edit(path, op, cloned, { nodes, bytes });
        }
      } else if (op === "remove") edit(path, "remove");
      else {
        if (typeof opObj.from !== "string") throw new Error("Copy and move require a string from pointer.");
        const from = pointerSegments(opObj.from), value = required(root, from, tick, "Source");
        if (op === "move" && from.length === path.length && from.every((v, k) => v === path[k])) return;
        if (op === "move" && path.length > from.length && from.every((v, k) => v === path[k]))
          throw new Error("Cannot move a value into one of its descendants.");
        const { cloned, nodes, bytes } = walkTree(value, path.length, true, tick);
        if (op === "move") edit(from, "remove");
        edit(path, "add", cloned, { nodes, bytes });
      }
      tick(totalNodes);
    } catch (error) {
      throw new Error(`Operation ${i + 1}: ${error instanceof Error ? error.message : "Invalid patch"}`);
    }
  });
  return featureResult(exactOutput(root, tick), "patched.json", `${operations.length} operations applied to the preview. Source unchanged.`);
}

export function runRecordTool(id: string, input: string, secondary: string, options: Record<string, string>) {
  boundedText(input); boundedText(secondary, "Configuration");
  if (id === "record-patch") return previewJsonPatch(input, secondary);
  const source = records(input), tick = workBudget();
  let output: JsonValue, summary = "";
  if (id === "record-project") {
    const mapping = parseExactJson(secondary);
    if (!isObject(mapping) || !Object.keys(mapping).length || Object.keys(mapping).length > 30)
      throw new Error("Map 1–30 output names to JSON Pointer strings in an object.");
    const fields = Object.entries(mapping).map(([name, pointer]) => {
      if (!name || typeof pointer !== "string") throw new Error("Output names must be nonempty and pointer values must be strings.");
      return { name, path: pointerSegments(pointer) };
    });
    requireChoice(options.missing, ["error", "null", "omit"], "missing-field policy");
    let count = source.length + 1;
    output = source.map((rec, i) => {
      const res: Record<string, JsonValue> = Object.create(null);
      for (const f of fields) {
        tick(f.path.length + 1);
        const found = resolvePointerSegments(rec, f.path);
        if (found.found || options.missing === "null") {
          if (++count > 10000) throw new Error("Projection would exceed 10,000 output values. Select fewer records or fields.");
          res[f.name] = found.found ? found.value : null;
        } else if (options.missing === "error") throw new Error(`Record ${i + 1}: missing field for ${f.name}.`);
      }
      return res;
    });
    summary = `${source.length} records projected into ${fields.length} named fields.`;
  } else if (id === "record-dedupe") {
    requireChoice(options.keep, ["first", "last"], "survivor policy");
    const path = pointerSegments(options.pointer ?? ""), selected = new Map<string, number>();
    source.forEach((rec, i) => {
      tick(path.length + 1);
      const found = resolvePointerSegments(rec, path), key = found.found ? "value:" + exactKey(found.value, tick) : "missing";
      if (options.keep === "last" || !selected.has(key)) selected.set(key, i);
    });
    const indices = new Set(selected.values());
    output = source.filter((_, i) => indices.has(i));
    summary = `${source.length - output.length} duplicates removed; ${output.length} survivors retain source order and numeric literals.`;
  } else if (id === "record-group") {
    const path = pointerSegments(options.pointer ?? ""), groups = new Map<string, { key: JsonValue; records: JsonValue[] }>();
    source.forEach((rec, i) => {
      const key = required(rec, path, tick, `Record ${i + 1}`);
      if (Array.isArray(key) || isObject(key)) throw new Error(`Record ${i + 1}: choose a scalar grouping field.`);
      const identity = exactKey(key, tick);
      let g = groups.get(identity);
      if (!g) { g = { key, records: [] }; groups.set(identity, g); }
      g.records.push(rec);
    });
    output = [...groups.values()];
    summary = `${source.length} records in ${groups.size} groups. First-seen key literals and group order are preserved.`;
  } else if (id === "record-sort") {
    requireChoice(options.direction, ["asc", "desc"], "sort direction");
    const path = pointerSegments(options.pointer ?? "");
    const rows = source.map((record, index) => {
      const value = required(record, path, tick, `Record ${index + 1}`), kind = jsonKind(value);
      const kindRank = SCALAR_RANK[kind];
      if (kindRank === undefined) throw new Error("Sort keys must be scalar values.");
      return { record, value, kindRank, index, number: value instanceof JsonNumber ? decimal(value.raw) : null };
    });
    const desc = options.direction === "desc";
    rows.sort((a, b) => {
      tick();
      let res = a.kindRank - b.kindRank;
      if (!res) res = a.number && b.number ? compareDecimal(a.number, b.number) : a.value === b.value ? 0 : a.value! < b.value! ? -1 : 1;
      return (desc ? -res : res) || a.index - b.index;
    });
    output = rows.map((r) => r.record);
    summary = `${source.length} records sorted. Equal keys keep source order; numbers are compared without rounding.`;
  } else if (id === "record-index") {
    const path = pointerSegments(options.pointer ?? ""), index: Record<string, JsonValue> = Object.create(null);
    source.forEach((rec, i) => {
      const key = required(rec, path, tick, `Record ${i + 1}`);
      if (typeof key !== "string") throw new Error(`Record ${i + 1}: index keys must be strings.`);
      if (Object.hasOwn(index, key)) throw new Error(`Record ${i + 1}: duplicate index key ${key.slice(0, 100)}.`);
      index[key] = rec;
    });
    output = index;
    summary = `${source.length} records indexed by unique string keys.`;
  } else if (id === "record-audit") {
    const rules = parseExactJson(secondary);
    if (!Array.isArray(rules) || !rules.length || rules.length > 30)
      throw new Error("Provide 1–30 rules with pointer, type and optional required fields.");
    const compiled = rules.map((r, i) => {
      if (!isObject(r) || typeof r.pointer !== "string" || typeof r.type !== "string" || (Object.hasOwn(r, "required") && typeof r.required !== "boolean"))
        throw new Error(`Rule ${i + 1}: use string pointer/type and boolean required.`);
      requireChoice(r.type, JSON_TYPES, "JSON type");
      return { pointer: r.pointer, path: pointerSegments(r.pointer), type: r.type, required: r.required !== false };
    });
    const findings: string[][] = [], entries = reportArray();
    let total = 0;
    source.forEach((rec, i) => {
      for (const r of compiled) {
        tick(r.path.length + 1);
        const res = resolvePointerSegments(rec, r.path), actual = res.found ? jsonKind(res.value) : "missing";
        if (res.found ? actual !== r.type : r.required) {
          total++;
          if (findings.length < 1000) {
            entries.push({ record: i + 1, pointer: r.pointer || "(root)", expected: r.type, actual });
            findings.push([String(i + 1), r.pointer || "(root)", r.type, actual]);
          }
        }
      }
    });
    const w = reportWriter();
    w.raw(`{"records":${source.length},"rules":${rules.length},"totalFindings":${total},"reportedFindings":${findings.length},"complete":${total === findings.length},"findings":`);
    w.raw(entries.finish()); w.raw("}");
    return featureResult(w.finish(), "record-audit.json", `${total} findings across ${source.length} records. ${total > 1000 ? "First 1,000 findings reported; narrow the input for the rest." : "All findings included."}`, {
      columns: ["Record", "Pointer", "Expected", "Actual"], rows: findings,
    });
  } else throw new Error("Choose a record preparation task.");
  return featureResult(exactOutput(output, tick), id + ".json", summary);
}
