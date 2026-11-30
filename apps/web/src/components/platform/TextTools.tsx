import { useBlocker } from "@tanstack/react-router";
import { useDeferredValue, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Select, SelectGroup, SelectItem } from "~/components/ui/select";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { Textarea } from "~/components/ui/textarea";
import {
  compareDigest, downloadText, renderFileTemplate, saveBrowserText, sha256, starterTemplates, useBrowserRead,
} from "~/lib/browser-helpers";
import { compareText, convertEncoding, markdownDocument, type DiffLine, type Encoding } from "~/lib/text-tools";
import { ResultPageControls, useResultPage } from "./ResultPage";
import { Field, platform, useAction, useData } from "./shared";

export const DELIMITERS = [[",", "Comma"], [";", "Semicolon"], ["\t", "Tab"]] as const;
export const copyText = (action: ReturnType<typeof useAction>, text: string, notice: string) =>
  void action.run(async () => { await navigator.clipboard.writeText(text); action.setNotice(notice); });
export const slicePage = <T,>(items: readonly T[], page: number, size = 50) => {
  const pages = Math.max(1, Math.ceil(items.length / size)), current = Math.min(page, pages - 1);
  return { pages, current, slice: items.slice(current * size, (current + 1) * size) };
};
const useDirtyGuard = (dirty: boolean, message: string) =>
  useBlocker({ shouldBlockFn: () => dirty && !window.confirm(message), enableBeforeUnload: dirty, disabled: !dirty });

export function ToolSection({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="space-y-4">
      <p className="text-sm text-muted-foreground">{hint}</p>
      {children}
    </section>
  );
}

export function ActionStatus({ error, notice }: { error?: string; notice?: string }) {
  return <>{error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}</>;
}

export function AreaField({ label, labelClass = "grid gap-2 text-sm", ...props }: ComponentProps<typeof Textarea> & { label: string; labelClass?: string }) {
  return <label className={labelClass}>{label}<Textarea {...props} /></label>;
}

export function SelectField({
  label, ariaLabel, value, onChange, options, disabled, className = "grid gap-2 text-sm",
}: {
  label: string; ariaLabel?: string; value: string | number; onChange: (value: string) => void;
  options: readonly (readonly [string | number, string] | string)[]; disabled?: boolean; className?: string;
}) {
  return (
    <label className={className}>
      {label}
      <Select aria-label={ariaLabel ?? label} value={value} disabled={disabled} onValueChange={onChange}>
        {options.map((o) => {
          const [v, text] = typeof o === "string" ? [o, o] : o;
          return <SelectItem key={String(v)} value={v}>{text}</SelectItem>;
        })}
      </Select>
    </label>
  );
}

export function CheckField({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function DataTable({ label, headers, scroll, children }: { label: string; headers: ReactNode[]; scroll?: string; children: ReactNode }) {
  return (
    <Table aria-label={label} scrollClassName={scroll}>
      <TableHeader><TableRow>{headers.map((h, i) => <TableHead key={i}>{h}</TableHead>)}</TableRow></TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  );
}

export function Pager({ page, pages, onPage, label, showCount, extra }: { page: number; pages: number; onPage: (page: number) => void; label: string; showCount?: boolean; extra?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" disabled={!page} onClick={() => onPage(page - 1)}>Previous {label}</Button>
      {showCount ? <span className="self-center text-sm">{page + 1} / {pages}</span> : null}
      <Button variant="outline" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)}>Next {label}</Button>
      {extra}
    </div>
  );
}

export function PreviewExport({
  text, note, filename, mime, downloadLabel, copyLabel, copyNotice, action, empty, downloadVariant, extra,
}: {
  text: string; note: string; filename: string; mime?: string; downloadLabel: string;
  copyLabel?: string; copyNotice?: string; action?: ReturnType<typeof useAction>;
  empty?: string; downloadVariant?: "outline"; extra?: ReactNode;
}) {
  return (
    <>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-lg border p-4 text-xs">{text.slice(0, 12000) || empty || ""}</pre>
      <p className="text-xs text-muted-foreground">{note}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant={downloadVariant} onClick={() => downloadText(filename, text, mime)}>{downloadLabel}</Button>
        {copyLabel && action ? <Button variant="outline" onClick={() => copyText(action, text, copyNotice ?? "Copied.")}>{copyLabel}</Button> : null}
        {extra}
      </div>
    </>
  );
}

export function TextToolSource({ label, onLoad, disabled = false }: { label: string; onLoad: (file: { path: string; text: string }) => void; disabled?: boolean }) {
  const [path, setPath] = useState(""), action = useBrowserRead();
  return (
    <div className="space-y-3">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        void action.run((s) => platform("/text?path=" + encodeURIComponent(path), "GET", undefined, s), onLoad);
      }}>
        <Field label={label + " file path"} required value={path} disabled={action.busy || disabled} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy || disabled}>Load {label}</Button>
        {action.busy ? <Button type="button" variant="outline" onClick={action.cancel}>Cancel loading {label}</Button> : null}
      </form>
      <ActionStatus error={action.error} />
    </div>
  );
}

export function TextCompare() {
  const [left, setLeft] = useState(""), [right, setRight] = useState(""), [ignore, setIgnore] = useState(false), [changesOnly, setChangesOnly] = useState(false);
  const [result, setResult] = useState<({ left: string; right: string; ignore: boolean } & ReturnType<typeof compareText>) | null>(null);
  const action = useAction(), deferredChangesOnly = useDeferredValue(changesOnly);
  const visible = useMemo(() => result?.lines.filter((line) => !deferredChangesOnly || line.kind !== "same") ?? [], [result, deferredChangesOnly]);
  return (
    <ToolSection label="Text comparison" hint="Compare two UTF-8 files up to 256 KiB each. Limit: 1,500 lines per file and one million line pairs. Files remain unchanged.">
      <form className="space-y-3" onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          setResult(null);
          const [a, b] = await Promise.all([platform("/text?path=" + encodeURIComponent(left)), platform("/text?path=" + encodeURIComponent(right))]);
          setResult({ left: a.path, right: b.path, ignore, ...compareText(a.text, b.text, ignore) });
        });
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Original file path" required value={left} disabled={action.busy} onChange={(e) => setLeft(e.target.value)} />
          <Field label="Updated file path" required value={right} disabled={action.busy} onChange={(e) => setRight(e.target.value)} />
        </div>
        <CheckField label="Ignore leading, trailing and repeated whitespace" checked={ignore} disabled={action.busy} onChange={setIgnore} />
        <Button disabled={action.busy}>Compare text files</Button>
      </form>
      <ActionStatus error={action.error} />
      {result ? (
        <>
          <p className="break-all text-sm">{result.left} → {result.right}</p>
          <p role="status">{result.added} lines added · {result.removed} lines removed{result.ignore ? " · Whitespace ignored" : ""}</p>
          <CheckField label="Show changed lines only" checked={changesOnly} onChange={setChangesOnly} />
          <TextComparisonRows lines={visible} />
        </>
      ) : null}
    </ToolSection>
  );
}

export function TextComparisonRows({ lines }: { lines: DiffLine[] }) {
  const page = useResultPage(lines);
  return (
    <>
      <div className="max-h-96 overflow-auto rounded-lg border p-3 font-mono text-xs" aria-label="Compared lines">
        {page.rows.map((l, i) => (
          <div key={i} className={"flex gap-3 whitespace-pre " + (l.kind === "added" ? "bg-success/10 text-success" : l.kind === "removed" ? "bg-destructive/10 text-destructive" : "")}>
            <span className="w-20 shrink-0 opacity-70">{l.before ?? "—"}:{l.after ?? "—"} {l.kind === "added" ? "+" : l.kind === "removed" ? "−" : " "}</span>
            <span>{l.text || " "}</span>
          </div>
        ))}
      </div>
      <ResultPageControls {...page} label="compared lines" />
    </>
  );
}

export function MarkdownReader() {
  const id = useId();
  const [loaded, setLoaded] = useState<({ path: string; text: string } & ReturnType<typeof markdownDocument>) | null>(null);
  return (
    <ToolSection label="Markdown reading room" hint="Read headings, lists, paragraphs, and fenced code with an outline. HTML, links, and images remain inert text. Up to 256 KiB and 1,500 blocks.">
      <TextToolSource label="Markdown" onLoad={(file) => setLoaded({ ...file, ...markdownDocument(file.text) })} />
      {loaded ? (
        <>
          <h3 className="font-mono break-all">{loaded.path}</h3>
          <p role="status" className="text-sm">{loaded.words} words · About {loaded.minutes} min at 200 words/min · {loaded.headings.length} headings · {loaded.codeBlocks} code blocks</p>
          <Disclosure>
            <DisclosureSummary>Document outline</DisclosureSummary>
            {loaded.headings.length ? (
              <nav aria-label="Document outline" className="grid gap-1">
                {loaded.headings.map((h) => (
                  <button key={h.index} className="text-left text-sm underline underline-offset-4 break-all" style={{ paddingInlineStart: (h.level - 1) * 12 }} onClick={() => {
                    const el = document.getElementById(id + "-" + h.index);
                    el?.focus({ preventScroll: true }); el?.scrollIntoView({ block: "nearest" });
                  }}>{h.text}</button>
                ))}
              </nav>
            ) : <p>No headings in this document.</p>}
            <Button variant="outline" onClick={() => downloadText("markdown-outline.txt", loaded.headings.map((h) => "  ".repeat(h.level - 1) + h.text).join("\n"), "text/plain")}>Download outline</Button>
          </Disclosure>
          <article aria-label="Markdown document" className="space-y-4 rounded-xl border bg-card p-5">
            {loaded.blocks.length ? loaded.blocks.map((b, i) =>
              b.kind === "heading" ? <div key={i} role="heading" aria-level={b.level} tabIndex={-1} id={id + "-" + i} className={b.level === 1 ? "text-2xl font-semibold break-words" : "text-lg font-semibold break-words"}>{b.text}</div>
                : b.kind === "code" ? <pre key={i} className="max-h-80 overflow-auto rounded-lg bg-muted p-4 text-xs">{b.text}</pre>
                : <p key={i} className="whitespace-pre-wrap break-words text-sm leading-7">{b.kind === "list" ? "• " : ""}{b.text}</p>,
            ) : <p>This document is empty.</p>}
          </article>
          <Disclosure>
            <DisclosureSummary>Markdown source</DisclosureSummary>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">{loaded.text}</pre>
          </Disclosure>
        </>
      ) : null}
    </ToolSection>
  );
}

const encodingOptions = [["utf8", "UTF-8 text"], ["base64", "Base64"], ["hex", "Hexadecimal"]] as const;
export function EncodingWorkbench() {
  const [input, setInput] = useState(""), [from, setFrom] = useState<Encoding>("utf8"), [to, setTo] = useState<Encoding>("base64");
  const [result, setResult] = useState<({ from: Encoding; to: Encoding } & ReturnType<typeof convertEncoding>) | null>(null), action = useAction();
  return (
    <ToolSection label="Encoding workbench" hint="Convert UTF-8, standard padded Base64, or hexadecimal locally. Input is limited to 256 KiB. Whitespace in Base64 and hex is ignored; invalid bytes and padding are rejected.">
      <TextToolSource label="Encoding source" onLoad={(file) => { setInput(file.text); setResult(null); }} />
      <AreaField label="Encoding input" rows={6} value={input} onChange={(e) => { setInput(e.target.value); setResult(null); }} />
      <div className="flex flex-wrap gap-3">
        <SelectField label="Decode from" value={from} options={encodingOptions} onChange={(v) => { setFrom(v as Encoding); setResult(null); }} />
        <SelectField label="Encode to" value={to} options={encodingOptions} onChange={(v) => { setTo(v as Encoding); setResult(null); }} />
      </div>
      <Button onClick={() => void action.run(async () => { setResult(null); setResult({ ...convertEncoding(input, from, to), from, to }); })}>Convert encoding</Button>
      {result ? (
        <>
          <p role="status">{result.bytes} decoded bytes · {result.from} → {result.to}</p>
          <PreviewExport
            text={result.output} empty="(empty)" filename={"encoded-output." + (result.to === "utf8" ? "txt" : result.to)}
            note="Preview shows the first 12,000 characters. Copy and download include all output."
            downloadLabel="Download encoding output" downloadVariant="outline" copyLabel="Copy encoding output" copyNotice="Encoding output copied." action={action}
            extra={<Button variant="ghost" disabled={new TextEncoder().encode(result.output).length > 262144} onClick={() => { setInput(result.output); setFrom(result.to); setTo(result.from); setResult(null); }}>Use output as input</Button>}
          />
        </>
      ) : null}
      <ActionStatus error={action.error} notice={action.notice} />
    </ToolSection>
  );
}

export function FileIntegrity() {
  const [result, setResult] = useState<{ name: string; bytes: number; sha256: string; computedAt: string } | null>(null);
  const [expected, setExpected] = useState(""), input = useRef<HTMLInputElement>(null), action = useAction();
  const comparison = useMemo(() => {
    if (!result || !expected.trim()) return "";
    try { return compareDigest(result.sha256, expected) ? "Match — the SHA-256 digests are identical." : "Mismatch — these SHA-256 digests differ."; }
    catch (e) { return e instanceof Error ? e.message : "Invalid expected digest"; }
  }, [result, expected]);
  return (
    <ToolSection label="SHA-256 verification" hint="Choose a local file up to 16 MiB to compute SHA-256 in your browser. File bytes are never uploaded. Compare with a digest from a trusted source to check integrity.">
      <label className="grid gap-2 text-sm">
        Local file to verify
        <input ref={input} type="file" disabled={action.busy} className="max-w-full rounded-lg border p-3 text-sm" onChange={(e) => {
          const file = e.target.files?.[0]; setResult(null);
          if (file) void action.run(async () => {
            if (file.size > 16 * 1024 * 1024) throw new Error("Choose a file of 16 MiB or less.");
            setResult({ name: file.name, bytes: file.size, sha256: await sha256(await file.arrayBuffer()), computedAt: new Date().toISOString() });
          });
        }} />
      </label>
      {action.busy ? <p role="status">Computing SHA-256…</p> : null}
      <Field label="Expected SHA-256 (optional)" maxLength={100} value={expected} onChange={(e) => setExpected(e.target.value)} />
      {result ? (
        <>
          <dl className="grid gap-3 rounded-lg border p-4">
            <div><dt className="text-xs text-muted-foreground">File</dt><dd className="break-all">{result.name} · {result.bytes.toLocaleString()} bytes</dd></div>
            <div><dt className="text-xs text-muted-foreground">SHA-256</dt><dd className="break-all font-mono text-sm">{result.sha256}</dd></div>
          </dl>
          {comparison ? <p role="status" className="text-sm">{comparison}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => copyText(action, result.sha256, "SHA-256 copied.")}>Copy SHA-256</Button>
            <Button variant="outline" onClick={() => downloadText("sha256-receipt.json", JSON.stringify({ ...result, algorithm: "SHA-256" }, null, 2), "application/json")}>Download integrity receipt</Button>
            <Button variant="ghost" onClick={() => { setResult(null); setExpected(""); action.setNotice(""); if (input.current) input.current.value = ""; }}>Clear verification</Button>
          </div>
        </>
      ) : null}
      <ActionStatus error={action.error} notice={action.notice} />
    </ToolSection>
  );
}

type NoteLoaded = { entry: { id: string; path: string }; canEdit: boolean; note: { body: string; revision: number; updatedAt: number; author: string } | null };
export function FileNotes({ initialPath = "" }: { initialPath?: string }) {
  const [path, setPath] = useState(initialPath), [loaded, setLoaded] = useState<NoteLoaded | null>(null), [body, setBody] = useState("");
  const action = useAction(), dirty = !!loaded && body !== (loaded.note?.body ?? "");
  useDirtyGuard(dirty, "Discard unsaved edits and leave this page?");
  return (
    <ToolSection label="File notes" hint="Notes are shared with everyone who can read the file in this workspace. Editors can update them.">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || window.confirm("Discard unsaved note edits and reload?"))
          void action.run(async () => { const d = await platform("/notes?path=" + encodeURIComponent(path)); setLoaded(d); setBody(d.note?.body ?? ""); });
      }}>
        <Field label="File or folder path" required value={path} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy}>Load notes</Button>
      </form>
      <ActionStatus error={action.error} notice={action.notice} />
      {loaded ? (
        <div className="space-y-3 rounded-xl border p-4">
          <h2 className="font-mono break-all">Notes for {loaded.entry.path}</h2>
          <AreaField label="Notes" rows={8} maxLength={4000} value={body} readOnly={!loaded.canEdit} onChange={(e) => setBody(e.target.value)} />
          <p className="text-xs text-muted-foreground">
            {body.length}/4000 characters · {loaded.note ? `Updated ${new Date(loaded.note.updatedAt).toLocaleString()} · Revision ${loaded.note.revision}` : "No notes yet"}{dirty ? " · Unsaved edits" : ""}
          </p>
          {loaded.canEdit ? (
            <Button disabled={action.busy || !dirty} onClick={() => void action.run(async () => {
              const res = await platform("/notes", "PUT", { path: loaded.entry.path, entryId: loaded.entry.id, revision: loaded.note?.revision ?? 0, body });
              setLoaded({ ...loaded, note: res.note }); action.setNotice("Notes saved.");
            })}>Save notes</Button>
          ) : <p className="text-sm">You have read-only access.</p>}
        </div>
      ) : <p className="text-sm text-muted-foreground">Load a file or folder to read or write its notes.</p>}
    </ToolSection>
  );
}

type Template = { id: string; name: string; body: string; contentType: string; revision?: number };
const templateTypes = ["text/plain", "text/markdown", "application/json", "text/csv"];
export function FileTemplates() {
  const data = useData("/templates", "templates"), action = useAction();
  const [draft, setDraft] = useState<Template>(starterTemplates[0]);
  const [baseline, setBaseline] = useState(() => JSON.stringify(starterTemplates[0])), [destination, setDestination] = useState("");
  const dirty = JSON.stringify(draft) !== baseline;
  useDirtyGuard(dirty, "Discard unsaved template changes?");
  const setTemplate = (next: Template) => { setDraft(next); setBaseline(JSON.stringify(next)); };
  async function save(copy = false) {
    const update = !!draft.revision && !copy;
    const res = await platform("/templates" + (update ? "/" + draft.id : ""), update ? "PATCH" : "POST", {
      name: draft.name, body: draft.body, contentType: draft.contentType, ...(update ? { revision: draft.revision } : {}),
    });
    setTemplate({ ...draft, ...res }); await data.refresh(); action.setNotice("Personal template saved.");
  }
  return (
    <ToolSection label="File templates" hint="Start with a built-in template or save up to 50 personal templates per workspace. Use {{name}} for the destination filename without its extension and {{date}} for today in UTC.">
      <ActionStatus error={action.error || data.error} notice={action.notice} />
      <label className="grid gap-2 text-sm">
        Choose template
        <Select aria-label="Choose template" value={draft.id} disabled={action.busy} onValueChange={(v) => {
          const next = [...starterTemplates, ...data.items].find((t) => t.id === v);
          if (next && (!dirty || window.confirm("Discard unsaved template changes?"))) setTemplate(next);
        }}>
          <SelectGroup label="Built-in starters">{starterTemplates.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}</SelectGroup>
          <SelectGroup label="Your templates">{data.items.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}</SelectGroup>
        </Select>
      </label>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void action.run(() => save()); }}>
        <Field label="Template name" disabled={action.busy} required maxLength={100} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <SelectField label="Template content type" disabled={action.busy} value={draft.contentType} options={templateTypes} onChange={(contentType) => setDraft({ ...draft, contentType })} />
        <AreaField label="Template body" className="font-mono" rows={9} disabled={action.busy} maxLength={4000} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
        <p className="text-xs text-muted-foreground">{draft.body.length}/4000 characters{dirty ? " · Unsaved template changes" : ""}</p>
        <div className="flex flex-wrap gap-3">
          <Button disabled={action.busy}>{draft.revision ? "Save template changes" : "Save personal template"}</Button>
          {draft.revision ? (
            <>
              <Button type="button" variant="outline" disabled={action.busy} onClick={() => void action.run(() => save(true))}>Save a copy under this name</Button>
              <Button type="button" variant="outline" disabled={action.busy} onClick={() => {
                if (window.confirm("Delete this template? Created files will remain."))
                  void action.run(async () => { await platform("/templates/" + draft.id, "DELETE"); setTemplate(starterTemplates[0]); await data.refresh(); });
              }}>Delete template</Button>
            </>
          ) : null}
        </div>
      </form>
      <form className="space-y-3 rounded-lg border p-4" onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const text = renderFileTemplate(draft.body, destination, draft.contentType);
          if (draft.contentType === "application/json") {
            try { JSON.parse(text); } catch { throw new Error("The template does not produce valid JSON. Fix its body before creating the file."); }
          }
          await saveBrowserText(destination, text, null, draft.contentType);
          action.setNotice("Created " + destination + ". Existing files are never overwritten.");
        });
      }}>
        <Field label="New file destination" disabled={action.busy} placeholder="/notes/review.md" required value={destination} onChange={(e) => setDestination(e.target.value)} />
        <Disclosure>
          <DisclosureSummary>Preview rendered file</DisclosureSummary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{renderFileTemplate(draft.body, destination, draft.contentType)}</pre>
        </Disclosure>
        <Button disabled={action.busy}>Create file from template</Button>
      </form>
    </ToolSection>
  );
}
