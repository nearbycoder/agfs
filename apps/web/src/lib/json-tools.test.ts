import { parseCsv } from "./csv-tools";
import { JsonNumber, compareJson, filterJsonl, inspectJson, jsonToCsv, jsonlRecords, parseExactJson, resolvePointer, stringifyExactJson } from "./json-tools";
import { describe, expect, it } from "vitest";

describe("lossless-json", () => {
  it("preserves large and exponent numeric tokens, escapes, and prototype keys", () => {
    const source = '{"n":9007199254740993,"e":1e999,"__proto__":"safe","a":[true,null,"a\\\"b"]}';
    expect(stringifyExactJson(parseExactJson(source))).toBe(source); expect(parseExactJson("-0")).toBeInstanceOf(JsonNumber);
  });
  it("rejects duplicate keys, invalid syntax and excessive depth", () => {
    for (const s of ['{"x":1,"x":2}', "[1,]", "[".repeat(42) + "0" + "]".repeat(42)]) expect(() => parseExactJson(s)).toThrow();
  });
  it("enforces value and source bounds", () => {
    expect(() => parseExactJson("[" + Array(10001).fill("0").join(",") + "]")).toThrow();
    expect(() => parseExactJson(JSON.stringify("x".repeat(262145)))).toThrow();
  });
});

describe("json-pointer", () => {
  const root = parseExactJson('{"a/b":{"~key":[null,9]},"":true,"__proto__":"own"}');
  it("resolves escaped keys, empty keys, arrays and root", () => {
    expect(resolvePointer(root, "/a~1b/~0key/0")).toEqual({ found: true, value: null });
    expect(resolvePointer(root, "/")).toEqual({ found: true, value: true });
    expect(resolvePointer(root, "").found).toBe(true); expect(resolvePointer(root, "/__proto__")).toEqual({ found: true, value: "own" });
  });
  it("distinguishes missing values and disallows inherited/index aliases", () => {
    for (const p of ["/missing", "/a~1b/~0key/01", "/a~1b/~0key/-", "/constructor"]) expect(resolvePointer(root, p)).toEqual({ found: false });
  });
  it("rejects invalid syntax", () => { expect(() => resolvePointer(root, "a")).toThrow(); expect(() => resolvePointer(root, "/~2")).toThrow(); });
});

describe("json-inspector", () => {
  it("preserves exact numbers and duplicate keys when formatting", () => {
    const d = inspectJson('{"n":9007199254740993,"n":1e400}'); expect(d.formatted).toContain("9007199254740993"); expect(d.formatted).toContain("1e400");
  });
  it("uses escaped JSON pointers and treats hostile keys as data", () => {
    const r = inspectJson('{"a/b":{"~":"<script>"},"__proto__":true}');
    expect(r.nodes.map((n) => n.path)).toEqual(["", "/a~1b", "/a~1b/~0", "/__proto__"]); expect(r.nodes[2].value).toBe('"<script>"');
  });
  it("handles scalar roots and reports syntax errors", () => { expect(inspectJson("null").nodes[0].value).toBe("null"); expect(() => inspectJson("{")).toThrow("Invalid JSON"); });
  it("bounds recursion and node count", () => {
    expect(() => inspectJson("[".repeat(42) + "0" + "]".repeat(42))).toThrow("depth");
    expect(() => inspectJson(JSON.stringify(Array(10001).fill(0)))).toThrow("10,000");
  });
  it("shows nonfinite parsed numbers explicitly instead of null", () => {
    expect(inspectJson("1e400").nodes[0].value).toBe("Infinity"); expect(inspectJson("-1e400").nodes[0].value).toBe("-Infinity");
  });
});

describe("json-compare", () => {
  const diff = (a: string, b: string) => compareJson(parseExactJson(a), parseExactJson(b));
  it("ignores object order and tracks nested changes with escaped paths", () => {
    expect(diff('{"x":1,"y":2}', '{"y":2,"x":1}')).toEqual([]);
    expect(diff('{"a/b":[1,2],"gone":true}', '{"a/b":[1,3],"new":null}').map((c) => [c.path, c.kind])).toEqual([["/a~1b/1", "changed"], ["/gone", "removed"], ["/new", "added"]]);
  });
  it("distinguishes types and exact numeric spelling", () => {
    expect(diff("1", '"1"')[0].path).toBe(""); expect(diff("1", "1.0")).toHaveLength(1); expect(diff("9007199254740992", "9007199254740993")).toHaveLength(1);
  });
  it("bounds large change sets", () => expect(() => diff(JSON.stringify(Array(2001).fill(0)), JSON.stringify(Array(2001).fill(1)))).toThrow());
});

describe("json-to-csv", () => {
  it("unions columns and preserves numbers, null and nested values", () =>
    expect(parseCsv(jsonToCsv(parseExactJson('[{"id":9007199254740993,"x":null},{"nested":{"a":1}}]')).text)).toEqual([["id", "x", "nested"], ["9007199254740993", "null", ""], ["", "", '{"a":1}']]));
  it("protects formula headers and values", () => expect(parseCsv(jsonToCsv(parseExactJson('[{"=key":"+formula"}]')).text)).toEqual([["'=key"], ["'+formula"]]));
  it("rejects nonrecords and empty schemas", () => { for (const s of ["{}", "[1]", "[]", "[{}]"]) expect(() => jsonToCsv(parseExactJson(s))).toThrow(); });
});

describe("jsonl-explorer", () => {
  it("isolates malformed lines and preserves original numbers", () => {
    const rows = jsonlRecords('\n{"level":"ERROR","id":9007199254740993}\n{bad}\nnull');
    expect(rows.map((r) => r.line)).toEqual([2, 3, 4]); expect(rows[0].raw).toContain("9007199254740993"); expect(rows[1].error).toBeTruthy(); expect(rows[2].error).toBe("");
  });
  it("filters level and text together", () => expect(filterJsonl(jsonlRecords('{"severity":"WARN","message":"Disk"}\n{"level":"info","message":"disk"}'), "DISK", "warn")).toHaveLength(1));
  it("bounds line count and supports empty files", () => { expect(jsonlRecords("\n")).toEqual([]); expect(() => jsonlRecords("\n".repeat(5001))).toThrow(); });
});
