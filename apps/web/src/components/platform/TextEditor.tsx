import { useBlocker } from "@tanstack/react-router";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Select, SelectItem } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { saveBrowserText } from "~/lib/browser-helpers";
import { utf8Bytes } from "~/lib/json-tools";
import { cleanText, createEditorIndex, editorPosition, lineRange, textReplacement, type CleanupOptions, type EditorIndex } from "~/lib/text-tools";

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}
import { Field, platform, useAction } from "./shared";

const initialCleanup: CleanupOptions = { trimTrailing: true, tabs: "keep", blankLines: "keep", lineEndings: "preserve", finalNewline: "preserve" };
const cleanupControls = [
  ["tabs", "Tabs", [["keep", "Keep tabs"], ["2", "Replace with 2 spaces"], ["4", "Replace with 4 spaces"]]],
  ["blankLines", "Blank lines", [["keep", "Keep all"], ["collapse", "Collapse consecutive blanks"], ["remove", "Remove blank lines"]]],
  ["lineEndings", "Line endings", [["preserve", "Preserve existing"], ["lf", "LF (Unix)"], ["crlf", "CRLF (Windows)"]]],
  ["finalNewline", "Final newline", [["preserve", "Preserve existing"], ["ensure", "Ensure one newline"], ["remove", "Remove final newlines"]]],
] as const;

const Check = ({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) => (
  <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />{label}</label>
);

function DraftActions({ applyLabel, undoLabel, canApply, canUndo, onApply, onUndo, error }: {
  applyLabel: string; undoLabel: string; canApply: boolean; canUndo: boolean; onApply: () => void; onUndo: () => void; error: string;
}) {
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button disabled={!canApply} onClick={() => canApply && onApply()}>{applyLabel}</Button>
        <Button variant="outline" disabled={!canUndo} onClick={() => canUndo && onUndo()}>{undoLabel}</Button>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </>
  );
}

export function TextCleanup({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false), [options, setOptions] = useState(initialCleanup);
  const [showWhitespace, setShowWhitespace] = useState(true), [undo, setUndo] = useState<{ before: string; after: string } | null>(null);
  const dValue = useDeferredValue(value), dOptions = useDeferredValue(options), stale = dValue !== value || dOptions !== options;
  const result = useMemo(() => {
    if (!open) return null;
    let output = dValue, error = "";
    try { output = cleanText(dValue, dOptions); } catch (e) { error = e instanceof Error ? e.message : "Could not clean text"; }
    const beforeBytes = utf8Bytes(dValue);
    return { value: output, error, beforeBytes, afterBytes: output === dValue ? beforeBytes : utf8Bytes(output) };
  }, [open, dValue, dOptions]);
  const preview = (t: string) => { const c = t.slice(0, 4000); return showWhitespace ? c.replace(/ /g, "·").replace(/\t/g, "→").replace(/\r/g, "␍").replace(/\n/g, "↵\n") : c; };
  return (
    <Disclosure open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <DisclosureSummary>Cleanup recipes</DisclosureSummary>
      {result ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {cleanupControls.map(([key, label, choices]) => (
              <label key={key} className="grid gap-2 text-sm">
                {label}
                <Select aria-label={"Cleanup " + label.toLowerCase()} value={options[key]} onValueChange={(v) => setOptions({ ...options, [key]: v })}>
                  {choices.map(([k, text]) => <SelectItem key={k} value={k}>{text}</SelectItem>)}
                </Select>
              </label>
            ))}
          </div>
          <Check label="Trim trailing spaces and tabs" checked={options.trimTrailing} onChange={(trimTrailing) => setOptions({ ...options, trimTrailing })} />
          <Check label="Show whitespace in preview" checked={showWhitespace} onChange={setShowWhitespace} />
          <div className="grid gap-3 sm:grid-cols-2">
            {([["Before", dValue, result.beforeBytes], ["After", result.value, result.afterBytes]] as const).map(([label, text, bytes]) => (
              <section key={label} className="min-w-0 space-y-2">
                <h4 className="text-sm font-medium">{label} · {bytes.toLocaleString()} bytes</h4>
                <pre className="max-h-52 overflow-auto rounded-lg border bg-muted/30 p-3 text-xs whitespace-pre-wrap break-all">{preview(text) || "(empty)"}</pre>
              </section>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Preview shows the first 4,000 characters. Recipes apply to the whole draft and can change whitespace inside string literals. Review before applying; the file is unchanged until Save.</p>
          <DraftActions
            applyLabel="Apply cleanup to draft" undoLabel="Undo cleanup" error={result.error}
            canApply={!disabled && !stale && !result.error && result.value !== value} canUndo={!disabled && !!undo && value === undo.after}
            onApply={() => { setUndo({ before: value, after: result.value }); onChange(result.value); }} onUndo={() => { onChange(undo!.before); setUndo(null); }}
          />
        </>
      ) : null}
    </Disclosure>
  );
}

export function TextReplace({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false), [find, setFind] = useState(""), [replacement, setReplacement] = useState("");
  const [matchCase, setMatchCase] = useState(true), [wholeWord, setWholeWord] = useState(false), [undo, setUndo] = useState<{ before: string; after: string } | null>(null);
  const dValue = useDeferredValue(value), dFind = useDeferredValue(find), dRep = useDeferredValue(replacement), dCase = useDeferredValue(matchCase), dWord = useDeferredValue(wholeWord);
  const stale = dValue !== value || dFind !== find || dRep !== replacement || dCase !== matchCase || dWord !== wholeWord;
  const result = useMemo(() => {
    if (!open) return null;
    try { return { ...textReplacement(dValue, dFind, dRep, dCase, dWord), error: "" }; }
    catch (e) { return { output: dValue, count: 0, samples: [], error: e instanceof Error ? e.message : "Cannot replace" }; }
  }, [open, dValue, dFind, dRep, dCase, dWord]);
  return (
    <Disclosure open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <DisclosureSummary>Find & replace in this draft</DisclosureSummary>
      {result ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Find literal text" maxLength={256} value={find} onChange={(e) => setFind(e.target.value)} />
            <label className="grid gap-2 text-sm">Replace with<textarea className="rounded-lg border bg-transparent p-3" rows={2} maxLength={4096} value={replacement} onChange={(e) => setReplacement(e.target.value)} /></label>
          </div>
          <div className="flex flex-wrap gap-4">
            <Check label="Match case" checked={matchCase} onChange={setMatchCase} />
            <Check label="Whole words" checked={wholeWord} onChange={setWholeWord} />
          </div>
          <p role="status" className="text-sm">{result.count} matches · Previewing up to 5 contexts</p>
          {result.samples.length ? (
            <div className="grid gap-3">
              {result.samples.map((s, i) => (
                <div key={i} className="grid gap-2 rounded-lg border p-3 sm:grid-cols-2">
                  <div><h4 className="mb-1 text-xs text-muted-foreground">Before</h4><pre className="whitespace-pre-wrap break-all text-xs">{s.before}</pre></div>
                  <div><h4 className="mb-1 text-xs text-muted-foreground">After</h4><pre className="whitespace-pre-wrap break-all text-xs">{s.after}</pre></div>
                </div>
              ))}
            </div>
          ) : null}
          <DraftActions
            applyLabel="Replace all in draft" undoLabel="Undo replacement" error={result.error}
            canApply={!disabled && !stale && !result.error && !!result.count && result.output !== value} canUndo={!disabled && !!undo && value === undo.after}
            onApply={() => { setUndo({ before: value, after: result.output }); onChange(result.output); }} onUndo={() => { onChange(undo!.before); setUndo(null); }}
          />
          <p className="text-xs text-muted-foreground">Changes stay in the editor until you save. Undo is available until another edit or save changes this draft.</p>
        </>
      ) : null}
    </Disclosure>
  );
}

export function EditorNavigation({ editor, value, wrap, onWrap }: { editor: RefObject<HTMLTextAreaElement | null>; value: string; wrap: boolean; onWrap: (wrap: boolean) => void }) {
  const index = useRef<EditorIndex | null>(null);
  if (!index.current) index.current = createEditorIndex(value);
  const [line, setLine] = useState("1"), [error, setError] = useState("");
  const [pos, setPos] = useState({ line: 1, column: 1, selected: 0, lines: index.current.lineStarts.length });
  const readIndex = useCallback((f: HTMLTextAreaElement, refresh = false) => {
    if (!index.current || (refresh && index.current.text !== f.value)) index.current = createEditorIndex(f.value);
    return index.current;
  }, []);
  const sync = useCallback((refresh = false) => {
    const f = editor.current;
    if (!f) return;
    const cur = readIndex(f, refresh), next = { ...editorPosition(cur, f.selectionStart, f.selectionEnd), lines: cur.lineStarts.length };
    setPos((p) => (p.line === next.line && p.column === next.column && p.selected === next.selected && p.lines === next.lines ? p : next));
  }, [editor, readIndex]);
  useEffect(() => { sync(true); }, [value, sync]);
  useEffect(() => {
    const f = editor.current;
    if (!f) return;
    const onCaret = () => sync(), onInput = () => sync(true), evs = ["select", "keyup", "click"] as const;
    evs.forEach((ev) => f.addEventListener(ev, onCaret)); f.addEventListener("input", onInput);
    return () => { evs.forEach((ev) => f.removeEventListener(ev, onCaret)); f.removeEventListener("input", onInput); };
  }, [editor, sync]);
  return (
    <Disclosure>
      <DisclosureSummary>Editor navigation · Ln {pos.line}, Col {pos.column}{pos.selected ? ` · ${pos.selected} selected` : ""}</DisclosureSummary>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        try {
          const f = editor.current;
          if (!f) return;
          const r = lineRange(readIndex(f, true), Number(line));
          f.focus(); f.setSelectionRange(r.start, r.end); sync(); setError("");
        } catch (err) { setError(err instanceof Error ? err.message : "Cannot locate line"); }
      }}>
        <Field label="Go to line" type="number" min={1} max={pos.lines} step={1} required value={line} onChange={(e) => setLine(e.target.value)} />
        <Button variant="outline">Select line</Button>
      </form>
      <Check label="Wrap long lines" checked={wrap} onChange={onWrap} />
      <p className="text-xs text-muted-foreground">{pos.lines} logical lines. Wrapped display lines do not change line numbers or file contents.</p>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </Disclosure>
  );
}

type EditorDocument = { path: string; text: string; etag: string | null; contentType: string; canEdit: boolean; isNew?: boolean };
export function TextEditor() {
  const [path, setPath] = useState(""), [doc, setDoc] = useState<EditorDocument | null>(null), [text, setText] = useState(""), [wrap, setWrap] = useState(true);
  const editor = useRef<HTMLTextAreaElement>(null), action = useAction(), dirty = !!doc && (text !== doc.text || !!doc.isNew);
  const textStats = useMemo(() => ({ bytes: utf8Bytes(text), lines: countLines(text) }), [text]);
  useBlocker({ shouldBlockFn: () => dirty && !window.confirm("Discard unsaved edits and leave this page?"), enableBeforeUnload: dirty, disabled: !dirty });
  const discard = () => !dirty || window.confirm("Discard unsaved text edits?");
  return (
    <section className="space-y-4" aria-label="Text editor">
      <p className="text-sm text-muted-foreground">Edit UTF-8 files up to 256 KiB. Saves keep the previous version in recovery and reject concurrent changes.</p>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        if (discard()) void action.run(async () => { const d = await platform("/text?path=" + encodeURIComponent(path)); setDoc(d); setText(d.text); });
      }}>
        <Field label="Text file path" required value={path} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy}>Open text file</Button>
        <Button type="button" variant="outline" disabled={action.busy || !path.startsWith("/") || path === "/"} onClick={() => {
          if (discard()) { setDoc({ path, text: "", etag: null, contentType: "text/plain", canEdit: true, isNew: true }); setText(""); }
        }}>New text file</Button>
      </form>
      {action.error ? <p role="alert" className="text-destructive">{action.error} Your current edits have been kept.</p> : null}
      {action.notice ? <p role="status">{action.notice}</p> : null}
      {doc ? (
        <div className="space-y-3">
          <h2 className="font-mono break-all">{doc.path}{doc.isNew ? " (new)" : ""}</h2>
          <TextReplace key={doc.path + (doc.etag ?? "new")} value={text} onChange={setText} disabled={!doc.canEdit || action.busy} />
          <TextCleanup key={doc.path + (doc.etag ?? "new")} value={text} onChange={setText} disabled={!doc.canEdit || action.busy} />
          <EditorNavigation editor={editor} value={text} wrap={wrap} onWrap={setWrap} />
          <label className="grid gap-2 text-sm">
            File contents
            <Textarea ref={editor} wrap={wrap ? "soft" : "off"} className="font-mono text-sm" rows={18} value={text} readOnly={!doc.canEdit || action.busy} onChange={(e) => setText(e.target.value)} spellCheck={false} />
          </label>
          <p className="text-xs text-muted-foreground">{textStats.bytes.toLocaleString()} / 262,144 bytes · {textStats.lines} lines{dirty ? " · Unsaved edits" : ""}</p>
          <div className="flex flex-wrap gap-3">
            <Button disabled={!doc.canEdit || action.busy || !dirty} onClick={() => void action.run(async () => {
              const res = await saveBrowserText(doc.path, text, doc.etag, doc.contentType);
              setDoc({ ...doc, text, etag: res.entry.etag, isNew: false }); action.setNotice("File saved.");
            })}>Save file</Button>
            <Button variant="outline" disabled={action.busy} onClick={() => void action.run(async () => { await navigator.clipboard.writeText(text); action.setNotice("Current text copied."); })}>Copy current text</Button>
          </div>
          {!doc.canEdit ? <p className="text-sm">You have read-only access to this file.</p> : null}
        </div>
      ) : <p className="text-sm text-muted-foreground">Open a file or start a new one. New files never replace an existing path.</p>}
    </section>
  );
}
