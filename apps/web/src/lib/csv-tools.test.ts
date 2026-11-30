import { csvToJson, exportCsv, parseCsv, profileColumn } from "./csv-tools";
import { describe, expect, it } from "vitest";

describe("csv-inspector", () => {
  it("handles quoted delimiters, escaped quotes and embedded newlines", () => expect(parseCsv('name,note\r\n"a,b","say ""yes""\nnext"\r\n')).toEqual([["name", "note"], ["a,b", 'say "yes"\nnext']]));
  it("preserves empty cells and accepts BOM and alternative delimiters", () => { expect(parseCsv("\ufeffa;b;", ";")).toEqual([["a", "b", ""]]); expect(parseCsv("")).toEqual([]); });
  it("rejects malformed quotes", () => { for (const s of ['"a', 'a"b', '"a"x']) expect(() => parseCsv(s)).toThrow(); });
  it("bounds table dimensions", () => { expect(() => parseCsv(",".repeat(200))).toThrow(); expect(() => parseCsv("a\n".repeat(5001))).toThrow(); });
});

describe("csv-profile", () => {
  it("distinguishes missing, blank, distinct and frequent values", () =>
    expect(profileColumn([["x"], [], [" "], ["x"], ["y"]], 0, 1)).toMatchObject({ total: 5, missing: 1, blank: 1, distinct: 2, irregular: 1, common: [["x", 2], ["y", 1]] }));
  it("summarizes finite numbers without coercing hex or empty values", () =>
    expect(profileColumn([["1"], ["3"], ["0x10"], [""], ["1e999"]], 0, 1)).toMatchObject({ numeric: 2, min: 1, max: 3, mean: 2 }));
  it("avoids displaying infinite averages and rejects invalid columns", () => { expect(profileColumn([["1e308"], ["1e308"]], 0, 1).mean).toBeNull(); expect(() => profileColumn([], 1, 1)).toThrow(); });
});

describe("csv-to-json", () => {
  it("preserves strings including long numbers and prototype keys", () => {
    const r = JSON.parse(csvToJson([["__proto__", "n"], ["safe", "9007199254740993"]]).text); expect(r[0].__proto__).toBe("safe"); expect(r[0].n).toBe("9007199254740993");
  });
  it("rejects ambiguous headers and ragged records", () => { for (const rows of [[["x", " x "]], [["", "y"]], [["a", "b"], ["1"]]]) expect(() => csvToJson(rows)).toThrow(); });
  it("bounds repeated headers and allows header-only CSV", () => {
    expect(JSON.parse(csvToJson([["a"]]).text)).toEqual([]); expect(() => csvToJson([["h".repeat(1000)], ...Array.from({ length: 2000 }, () => ["x"])])).toThrow();
  });
});

describe("csv-download", () => {
  it("round-trips delimiters, multiline cells and uneven rows", () => { const rows = [["x;y", 'a"b'], ["one\ntwo"]]; expect(parseCsv(exportCsv(rows, ";"), ";")).toEqual(rows); });
  it("protects formulas including whitespace prefixes", () => expect(parseCsv(exportCsv([[" =1", "-2", "@SUM(A1)", "safe"]]))[0]).toEqual(["' =1", "'-2", "'@SUM(A1)", "safe"]));
  it("bounds expansion and rejects invalid separators", () => { expect(() => exportCsv([["x".repeat(1048576)]])).toThrow(); expect(() => exportCsv([], "|")).toThrow(); });
});
