import { arrayToJsonl, boundedAgentText, chunkContext, compareLineSets, contextPack, csvMarkdown, joinCsv, jsonShape, jsonlToArray, matchesPathGlob, mergePatch, projectCsv, promptVariables, redactJson, selectJsonRecords, testPathScope, verifyAgentWebhook } from "./agent-tools";
import { parseCsv } from "./csv-tools";
import { parseExactJson, stringifyExactJson } from "./json-tools";
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

describe("agent-context", () => {
  it("renders literal variables once and rejects missing or non-string values", () => {
    expect(promptVariables("Hi {{ name }}, {{task}}", '{"name":"{{task}}","task":"$&"}')).toBe("Hi {{task}}, $&");
    expect(() => promptVariables("{{missing}}", "{}")).toThrow("Missing variables");
    expect(() => promptVariables("{{n}}", '{"n":1}')).toThrow("must be a string");
    expect(() => promptVariables("{{x}}", "[]")).toThrow("object");
  });
  it("chunks whole lines with progressing overlap and correct ranges", () => {
    const chunks = chunkContext(Array.from({ length: 10 }, (_, i) => String(i).repeat(30)).join("\n"), 100, 1);
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([[1, 3], [3, 5], [5, 7], [7, 9], [9, 10]]);
    expect(chunks.every((c) => c.text.length <= 100)).toBe(true); expect(chunkContext("", 100, 0)).toEqual([]); expect(chunkContext("a\nb", 100, 20)).toHaveLength(1);
  });
  it("refuses long indivisible lines and unbounded parameters", () => {
    expect(() => chunkContext("x".repeat(200), 100, 0)).toThrow("line exceeds");
    expect(() => chunkContext("x", 0, 0)).toThrow("chunk size"); expect(() => chunkContext("x", 100, 21)).toThrow("overlap");
  });
  it("bundles ordered paths and versions without truncation", () => {
    const files = [{ path: "/b.md", text: "B", etag: "b1" }, { path: "/a.json", text: "A", etag: "a1" }], pack = contextPack(files, 8000, "Review");
    expect(JSON.parse(pack.output).files).toEqual(files); expect(pack.estimatedTokens).toBe(Math.ceil(new TextEncoder().encode(pack.output).length / 3));
  });
  it("fails visibly on budget, count, duplicates and UTF-8 byte size", () => {
    expect(() => contextPack([{ path: "/a", text: "x".repeat(3000) }], 100, "")).toThrow("No content was truncated");
    expect(() => contextPack(Array(21).fill({ path: "/x", text: "" }), 8000, "")).toThrow("1–20");
    expect(() => contextPack([{ path: "/a", text: "" }, { path: "/a", text: "" }], 8000, "")).toThrow("distinct");
    expect(() => boundedAgentText("😀".repeat(65537))).toThrow("256 KiB");
    expect(() => promptVariables("{{x}}{{x}}", JSON.stringify({ x: "y".repeat(140000) }))).toThrow("256 KiB");
  });
});

describe("agent-data", () => {
  it("projects and reorders quoted columns, protecting formula output", () =>
    expect(parseCsv(projectCsv('id,name,formula\n1,"Ada, A",=1+1', ["name", "formula"]))).toEqual([["name", "formula"], ["Ada, A", "'=1+1"]]));
  it("rejects unknown, duplicated, and ragged projection columns", () => {
    expect(() => projectCsv("a,b\n1,2", ["c"])).toThrow("Unknown"); expect(() => projectCsv("a,a\n1,2", ["a"])).toThrow("unique");
    expect(() => projectCsv("a,b\n1", ["a"])).toThrow("same number"); expect(() => projectCsv("a,b\n1,2", ["a", "a"])).toThrow("distinct");
  });
  it("left joins unmatched rows and resolves all header collisions", () =>
    expect(parseCsv(joinCsv("id,name,right.name\n1,A,Q\n2,B,R", "id,name\n1,Z", "id", "left")))
      .toEqual([["id", "name", "right.name", "right.right.name"], ["1", "A", "Q", "Z"], ["2", "B", "R", ""]]));
  it("inner joins omit unmatched rows and reject ambiguous keys", () => {
    expect(parseCsv(joinCsv("id,x\n1,a\n2,b", "id,y\n1,c", "id", "inner"))).toHaveLength(2);
    expect(() => joinCsv("id\n1", "id\n1\n1", "id", "left")).toThrow("unique"); expect(() => joinCsv("id\n1", 'id\n""', "id", "left")).toThrow("nonempty");
  });
  it("escapes Markdown table delimiters, multiline fields, and HTML", () =>
    expect(csvMarkdown('name,text\na,"x|y\n<script>"')).toContain("x\\|y &lt;script&gt;"));
  it("compares line sets with stable order and explicit normalization", () => {
    expect(compareLineSets("a\nb\na\n", "b\nc\n", "union", "exact")).toEqual(["a", "b", "c"]);
    expect(compareLineSets("a\nb", "b\nc", "left-only", "exact")).toEqual(["a"]);
    expect(compareLineSets("a\nb", "b\nc", "right-only", "exact")).toEqual(["c"]);
    expect(compareLineSets(" a \nb", "a\nc", "intersection", "trim")).toEqual(["a"]);
    expect(compareLineSets("", "", "union", "exact")).toEqual([]);
  });
  it.each([
    ["/outputs/a.json", "/outputs/**/*.json", true], ["/outputs/deep/a.json", "/outputs/**/*.json", true], ["/outputs/deep/a.json", "/outputs/*.json", false],
    ["/outputs/a.json", "/outputs/?.json", true], ["/outputs/ab.json", "/outputs/?.json", false], ["/outputs/a.json", "/output*/*.json", true],
    ["/outputs/a[1].json", "/outputs/a[1].json", true], ["/private/a.json", "/outputs/**", false], ["/outputs/deep/a.json", "/outputs/**/a.json", true],
  ])("matches %s against %s", (path, pattern, expected) => expect(matchesPathGlob(path, pattern)).toBe(expected));
  it("bounds scope matching work and requires absolute paths", () => {
    expect(() => testPathScope("relative", "/**")).toThrow("absolute");
    expect(() => testPathScope(Array(501).fill("/x").join("\n"), "/**")).toThrow("500");
    expect(() => testPathScope(Array(500).fill("/" + "x".repeat(1000)).join("\n"), "/" + "*".repeat(200))).toThrow("too large");
  });
});

describe("agent-json", () => {
  it("applies object merge/delete and array replacement without rounding", () => {
    const target = parseExactJson('{"nested":{"keep":9007199254740993,"delete":1},"array":[1,2]}');
    expect(stringifyExactJson(mergePatch(target, parseExactJson('{"nested":{"delete":null,"add":1e400},"array":[3]}')))).toBe('{"nested":{"keep":9007199254740993,"add":1e400},"array":[3]}');
    expect(stringifyExactJson(target)).toContain('"delete":1');
  });
  it("handles scalar patches and prototype-looking keys as data", () => {
    expect(stringifyExactJson(mergePatch(parseExactJson('{"a":1}'), parseExactJson("null")))).toBe("null");
    const value = mergePatch(null, parseExactJson('{"__proto__":{"polluted":true}}'));
    expect(Object.getPrototypeOf(value)).toBeNull(); expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it("redacts escaped keys, arrays and selected parents while preserving numbers", () => {
    expect(redactJson('{"a/b":{"~key":"secret","n":9007199254740993},"users":[{"email":"private"}]}', ["/a~1b/~0key", "/users/0/email"])).toBe('{"a/b":{"~key":"[REDACTED]","n":9007199254740993},"users":[{"email":"[REDACTED]"}]}');
    expect(redactJson('{"a":{"b":1}}', ["/a", "/a/b"])).toBe('{"a":"[REDACTED]"}'); expect(redactJson('{"a":1}', [""])).toBe('"[REDACTED]"');
  });
  it("rejects missing and malformed redaction paths", () => {
    expect(() => redactJson('{"a":null}', ["/b"])).toThrow("Missing"); expect(() => redactJson('{"a":null}', ["/a~2"])).toThrow("escapes");
    expect(() => redactJson("[1]", ["/01"])).toThrow("Missing"); expect(() => redactJson("{}", [])).toThrow("1–100");
  });
  it("profiles heterogeneous array field types without coercion", () =>
    expect(jsonShape('[{"x":1},{"x":null},{"x":"1"}]').find((p) => p.path === "/*/x")).toEqual({ path: "/*/x", types: ["null", "number", "string"], occurrences: 3 }));
  it("filters exact values and distinguishes null from missing", () => {
    const source = '[{"id":9007199254740993,"x":null},{"id":9007199254740992},{"id":"9007199254740993"}]';
    expect(stringifyExactJson(selectJsonRecords(source, "/id", "9007199254740993", "equals"))).toBe('[{"id":9007199254740993,"x":null}]');
    expect(selectJsonRecords(source, "/x", "", "exists")).toHaveLength(1);
    expect(selectJsonRecords(source, "/x", "", "missing")).toHaveLength(2);
    expect(selectJsonRecords(source, "/id", "993", "contains")).toHaveLength(2);
  });
  it("roundtrips JSONL including unsafe integers, exponents and null", () => {
    const source = '[9007199254740993,1e400,null,{"text":"a\\nb"}]';
    expect(jsonlToArray(arrayToJsonl(source))).toBe(source); expect(arrayToJsonl("[]")).toBe(""); expect(jsonlToArray(" \nnull\n\n")).toBe("[null]");
  });
  it("reports exact bad JSONL lines and rejects duplicate keys", () => {
    expect(() => jsonlToArray("1\n\n{bad}\n")).toThrow("Line 3"); expect(() => arrayToJsonl('[{"x":1,"x":2}]')).toThrow("Duplicate");
  });
});

describe("agent-signature", () => {
  const secret = "test-only-secret", body = '{"id":1}', timestamp = "1800000000";
  const signed = "v1=" + createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
  it("verifies exact bytes with constant-time Web Crypto and freshness", async () => {
    expect((await verifyAgentWebhook(body, secret, timestamp, signed, 1800000100000)).accepted).toBe(true);
    expect((await verifyAgentWebhook(body + " ", secret, timestamp, signed, 1800000100000)).signatureValid).toBe(false);
    expect((await verifyAgentWebhook(body, "wrong", timestamp, signed, 1800000100000)).accepted).toBe(false);
  });
  it("accepts either rotation signature but rejects stale and future requests", async () => {
    expect((await verifyAgentWebhook(body, secret, timestamp, "v1=" + "0".repeat(64) + "," + signed, 1800000100000)).accepted).toBe(true);
    expect((await verifyAgentWebhook(body, secret, timestamp, signed, 1800000301000)).accepted).toBe(false);
    expect((await verifyAgentWebhook(body, secret, timestamp, signed, 1799999999000)).accepted).toBe(false);
  });
  it("rejects malformed headers", async () => {
    await expect(verifyAgentWebhook(body, secret, "bad", signed)).rejects.toThrow("Unix seconds");
    await expect(verifyAgentWebhook(body, secret, timestamp, "v1=xyz")).rejects.toThrow("64 hex");
  });
});
