import { chooseReadme, readmeBlocks } from "./browser-helpers";
import { MAX_TEXT_BYTES, cleanText, compareText, convertEncoding, createEditorIndex, decodeEditableText, editorPosition, lineDiffPage, lineRange, markdownDocument, prepareLineDiff, textBlob, textReplacement, type CleanupOptions } from "./text-tools";
import { describe, expect, it } from "vitest";

describe("text-diff", () => {
  it("aligns unchanged lines between independent edits", () => {
    const d = compareText("a\nb\nc\nd", "A\nb\nC\nd");
    expect(d.added).toBe(2); expect(d.removed).toBe(2); expect(d.lines.filter((l) => l.kind === "same").map((l) => l.text)).toEqual(["b", "d"]);
  });
  it("handles empty files and optional whitespace normalization", () => {
    expect(compareText("", "x").added).toBe(1); expect(compareText(" a  b ", "a b", true).removed).toBe(0); expect(compareText("a\n", "a").removed).toBe(1);
  });
  it("bounds quadratic work", () => expect(() => compareText("a\n".repeat(1100), "b\n".repeat(1100))).toThrow("million"));
});

describe("line-diff", () => {
  it("preserves unchanged context and original line numbers around changes", () =>
    expect(lineDiffPage(prepareLineDiff("header\nold\ntail\n", "header\nnew\ntail\n"), 0).rows).toEqual([
      { sign: " ", line: 1, text: "header" }, { sign: "−", line: 2, text: "old" }, { sign: "+", line: 2, text: "new" }, { sign: " ", line: 3, text: "tail" }, { sign: " ", line: 4, text: "" },
    ]));
  it("makes every change reachable while bounding each page to 100 rows", () => {
    const before = Array.from({ length: 4000 }, (_, i) => `old ${i + 1}`), after = Array.from({ length: 4000 }, (_, i) => `new ${i + 1}`);
    const model = prepareLineDiff(before.join("\n"), after.join("\n")), first = lineDiffPage(model, 0); expect(first.pages).toBe(80);
    const rows = Array.from({ length: first.pages }, (_, p) => { const r = lineDiffPage(model, p); expect(r.rows.length).toBeLessThanOrEqual(100); return r.rows; }).flat();
    expect(rows.filter((r) => r.sign === "−").map((r) => r.text)).toEqual(before);
    expect(rows.filter((r) => r.sign === "+").map((r) => r.text)).toEqual(after);
    expect(rows.at(-1)).toEqual({ sign: "+", line: 4000, text: "new 4000" });
    expect(lineDiffPage(model, 999).page).toBe(79); expect(lineDiffPage(model, -1).page).toBe(0); expect(lineDiffPage(model, NaN).page).toBe(0);
  });
  it("keeps unchanged documents compact and handles empty/deleted files", () => {
    expect(lineDiffPage(prepareLineDiff("a\nb\nc\nd\ne", "a\nb\nc\nd\ne"), 0).rows).toEqual([3, 4, 5].map((line) => ({ sign: " ", line, text: ["a", "b", "c", "d", "e"][line - 1] })));
    expect(lineDiffPage(prepareLineDiff("", ""), 0).rows).toEqual([{ sign: " ", line: 1, text: "" }]);
    expect(lineDiffPage(prepareLineDiff("old", ""), 0).rows.map((r) => r.sign)).toEqual(["−", "+"]);
  });
});

describe("text-cleanup", () => {
  const defaults: CleanupOptions = { trimTrailing: false, tabs: "keep", blankLines: "keep", lineEndings: "preserve", finalNewline: "preserve" };
  it("preserves exact source when no recipes are enabled", () => { const s = "a\t \r\nb\n\n"; expect(cleanText(s, defaults)).toBe(s); });
  it("normalizes endings, tabs and trailing whitespace explicitly", () =>
    expect(cleanText("a\t \r\n\tb\t\r", { ...defaults, trimTrailing: true, tabs: "2", lineEndings: "lf", finalNewline: "ensure" })).toBe("a\n  b\n"));
  it("collapses or removes blank lines without changing nonempty content", () => {
    expect(cleanText("a\n\n \n\nb\n", { ...defaults, blankLines: "collapse" })).toBe("a\n\nb\n");
    expect(cleanText("\na\n\nb", { ...defaults, blankLines: "remove" })).toBe("a\nb");
  });
  it("guards expanded output and can remove final newlines", () => {
    expect(() => cleanText("\t".repeat(70000), { ...defaults, tabs: "4" })).toThrow();
    expect(cleanText("a\r\n\r\n", { ...defaults, finalNewline: "remove" })).toBe("a");
  });
});

describe("text-replace", () => {
  it("matches literal punctuation and preserves replacement dollar sequences", () => expect(textReplacement("a.b aXb a.b", "a.b", "$&").output).toBe("$& aXb $&"));
  it("supports case and Unicode word boundaries", () => {
    expect(textReplacement("Cat cat caterpillar", "cat", "dog", false, true).output).toBe("dog dog caterpillar");
    expect(textReplacement("猫 猫咪", "猫", "犬", true, true).output).toBe("犬 猫咪");
  });
  it("counts matches, bounds previews, and supports deletion", () => {
    const r = textReplacement("a ".repeat(10), "a", ""); expect(r.count).toBe(10); expect(r.samples).toHaveLength(5); expect(r.output).toBe(" ".repeat(10));
  });
  it("prevents oversized output and unbounded matches", () => {
    expect(() => textReplacement("x".repeat(10001), "x", "a")).toThrow();
    expect(() => textReplacement("x".repeat(1000), "x", "界".repeat(100))).toThrow();
    expect(textReplacement("unchanged", "", "").count).toBe(0);
  });
});

describe("text-format", () => {
  it("preserves Unicode and the byte order mark", () => expect(decodeEditableText(new TextEncoder().encode("\ufeffHello 🌍").buffer)).toBe("\ufeffHello 🌍"));
  it("rejects binary and invalid UTF-8", () => {
    expect(() => decodeEditableText(new Uint8Array([0]).buffer)).toThrow(); expect(() => decodeEditableText(new Uint8Array([0xff]).buffer)).toThrow();
  });
  it("bounds bytes rather than characters and permits empty files", () => {
    expect(textBlob("").size).toBe(0); expect(() => textBlob("🌍".repeat(MAX_TEXT_BYTES / 2))).toThrow();
    expect(() => decodeEditableText(new Uint8Array(MAX_TEXT_BYTES + 1).buffer)).toThrow();
  });
});

describe("encoding-workbench", () => {
  it("round-trips Unicode and preserves BOM", () => {
    const text = "\ufeffHello 🌍", b64 = convertEncoding(text, "utf8", "base64").output;
    expect(convertEncoding(b64, "base64", "utf8").output).toBe(text); expect(convertEncoding("61 62 63", "hex", "utf8").output).toBe("abc");
  });
  it("rejects invalid UTF-8, hex, padding and noncanonical Base64", () => {
    for (const [v, from] of [["ff", "hex"], ["0", "hex"], ["Zg=", "base64"], ["Zh==", "base64"]] as const) expect(() => convertEncoding(v, from, "utf8")).toThrow();
  });
  it("supports binary conversions without decoding text and bounds input", () => {
    expect(convertEncoding("/w==", "base64", "hex").output).toBe("ff");
    expect(() => convertEncoding("x".repeat(262145), "utf8", "hex")).toThrow(); expect(() => convertEncoding("\ud800", "utf8", "hex")).toThrow();
  });
});

describe("markdown-reader", () => {
  it("builds outline without treating fenced headings as headings", () => {
    const d = markdownDocument("# Title\nhello world\n```\n# code\n```\n## Next");
    expect(d.headings.map((h) => h.text)).toEqual(["Title", "Next"]); expect(d.codeBlocks).toBe(1); expect(d.words).toBe(4);
  });
  it("keeps hostile markup as inert text", () => expect(markdownDocument("<script>alert(1)</script>").blocks[0].text).toBe("<script>alert(1)</script>"));
  it("bounds source and rendered blocks", () => { expect(() => markdownDocument("x".repeat(262145))).toThrow(); expect(() => markdownDocument("x\n".repeat(1501))).toThrow(); });
});

describe("editor-position", () => {
  const referencePosition = (text: string, start: number, end: number) => {
    const cursor = Math.max(0, Math.min(start, text.length)), prefix = text.slice(0, cursor);
    return { line: prefix.split("\n").length, column: Array.from(prefix.slice(prefix.lastIndexOf("\n") + 1)).length + 1, selected: Array.from(text.slice(cursor, Math.max(cursor, Math.min(end, text.length)))).length };
  };
  it("locates LF/CRLF lines and the final empty line", () => {
    expect(lineRange("first\r\nsecond\r\n", 2)).toEqual({ start: 7, end: 13 }); expect(lineRange("a\n", 2)).toEqual({ start: 2, end: 2 }); expect(lineRange("", 1)).toEqual({ start: 0, end: 0 });
  });
  it("rejects invalid line numbers", () => { for (const n of [0, -1, 1.5, NaN, 3]) expect(() => lineRange("a\nb", n)).toThrow(); });
  it("reports Unicode character columns and selections", () => expect(editorPosition("a\n😀xy", 4, 6)).toEqual({ line: 2, column: 2, selected: 2 }));
  it("preserves every UTF-16 selection boundary across Unicode and newline forms", () => {
    for (const text of ["", "plain\ntext\n", "a\r\nb\r\n\r", "😀x𐀀\n🧑🏽‍💻e\u0301\r\n", "\ud800a\udc00\ud800\ud800\udc00\udc00\n"]) {
      const index = createEditorIndex(text);
      for (let s = 0; s <= text.length; s++) for (let e = 0; e <= text.length; e++) expect(editorPosition(index, s, e)).toEqual(referencePosition(text, s, e));
    }
  });
  it("counts surrogate halves independently when a selection starts or ends inside a pair", () => {
    const index = createEditorIndex("😀😀");
    expect(editorPosition(index, 1, 3)).toEqual({ line: 1, column: 2, selected: 2 }); expect(editorPosition(index, 1, 4)).toEqual({ line: 1, column: 2, selected: 2 });
    expect(editorPosition(index, 0, 4)).toEqual({ line: 1, column: 1, selected: 2 }); expect(editorPosition(index, 2, 4)).toEqual({ line: 1, column: 2, selected: 1 });
  });
  it("counts code points rather than graphemes for combining marks and joined emoji", () => {
    const index = createEditorIndex("e\u0301🧑🏽‍💻"); expect(editorPosition(index, 2, index.text.length)).toEqual({ line: 1, column: 3, selected: 4 });
  });
  it("keeps CRLF caret columns and selections distinct from selectable line content", () => {
    const index = createEditorIndex("😀\r\nx\r\n");
    expect(lineRange(index, 1)).toEqual({ start: 0, end: 2 }); expect(lineRange(index, 2)).toEqual({ start: 4, end: 5 }); expect(lineRange(index, 3)).toEqual({ start: 7, end: 7 });
    expect(editorPosition(index, 3, 5)).toEqual({ line: 1, column: 3, selected: 2 }); expect(editorPosition(index, 4, 7)).toEqual({ line: 2, column: 1, selected: 3 });
  });
  it("preserves empty lines, bare CRs and terminal CR line ranges", () => {
    for (const text of ["", "\n\n", "\r\n\r\n", "x\ry\r", "x\n\r"]) {
      const index = createEditorIndex(text); let start = 0;
      text.split("\n").forEach((c, offset) => { const exp = { start, end: start + c.replace(/\r$/, "").length }; expect(lineRange(index, offset + 1)).toEqual(exp); expect(lineRange(text, offset + 1)).toEqual(exp); start += c.length + 1; });
    }
  });
  it("clamps and coerces caret bounds just like slicing the draft", () => {
    const text = "a😀\r\nx", index = createEditorIndex(text), bounds = [-Infinity, -100, -0.5, 0, 1.9, 2.1, 6, 99, Infinity, NaN];
    for (const s of bounds) for (const e of bounds) { const exp = referencePosition(text, s, e); expect(editorPosition(index, s, e)).toEqual(exp); expect(editorPosition(text, s, e)).toEqual(exp); }
  });
  it("rejects invalid and out-of-document indexed lines with the existing messages", () => {
    const index = createEditorIndex("a\nb");
    for (const line of [0, -1, 1.5, NaN, Infinity, -Infinity]) expect(() => lineRange(index, line)).toThrow("Enter a whole line number starting at 1.");
    for (const line of [3, 100000]) expect(() => lineRange(index, line)).toThrow("That line is outside this document.");
  });
  it("keeps document revisions independent", () => {
    const before = createEditorIndex("a\n😀"), after = createEditorIndex("😀b");
    expect(editorPosition(after, 3, 3)).toEqual({ line: 1, column: 3, selected: 0 }); expect(editorPosition(before, 4, 4)).toEqual({ line: 2, column: 2, selected: 0 });
    expect(lineRange(before, 2)).toEqual({ start: 2, end: 4 }); expect(() => lineRange(after, 2)).toThrow("That line is outside this document.");
  });
  it("bounds repeated large-document lookups to logarithmic index reads", () => {
    const lineCount = 50000, original = createEditorIndex("😀x\r\n".repeat(lineCount)); let reads = 0;
    const countReads = (o: readonly number[]) => new Proxy(o, { get(t, p, r) { if (typeof p === "string" && /^\d+$/.test(p)) reads++; return Reflect.get(t, p, r); } });
    const index = { ...original, lineStarts: countReads(original.lineStarts), surrogatePairEnds: countReads(original.surrogatePairEnds) };
    for (const line of [1, 100, 25000, 49999, 50000]) {
      const start = (line - 1) * 5;
      reads = 0; expect(lineRange(index, line)).toEqual({ start, end: start + 3 }); expect(reads).toBeLessThanOrEqual(2);
      reads = 0; expect(editorPosition(index, start + 2, original.text.length)).toEqual({ line, column: 2, selected: (lineCount - line) * 4 + 3 });
      expect(reads).toBeLessThanOrEqual(5 * Math.ceil(Math.log2(lineCount + 2)) + 1);
    }
    expect(editorPosition(index, original.text.length, original.text.length)).toEqual({ line: lineCount + 1, column: 1, selected: 0 });
  });
});

describe("readme", () => {
  it("prefers Markdown and ignores folders", () =>
    expect(chooseReadme([{ name: "README.txt", path: "/README.txt", kind: "file" }, { name: "ReadMe.md", path: "/ReadMe.md", kind: "file" }, { name: "README", path: "/README", kind: "folder" }])?.path).toBe("/ReadMe.md"));
  it("keeps HTML and links as inert text and recognizes code", () =>
    expect(readmeBlocks("# Hello\n<script>x</script>\n```html\n<img src=x>\n```")).toEqual([{ kind: "heading", level: 1, text: "Hello" }, { kind: "paragraph", text: "<script>x</script>" }, { kind: "code", text: "<img src=x>" }]));
  it("bounds line rendering", () => expect(() => readmeBlocks("\n".repeat(5001))).toThrow());
});
