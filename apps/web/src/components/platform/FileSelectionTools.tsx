import { useMemo, useState } from "react";
import type { FsEntry } from "@agfs/contracts";
import { useBlocker } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Select, SelectItem } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { downloadText, releaseHandoff, renamePlan, runInputSelection, saveBrowserText, selectionCopy, type HandoffArtifact, type PathCopyFormat, type RenameEntry } from "~/lib/browser-helpers";
import { Field, platform, useAction } from "./shared";

export function FileSelectionTools({ entries, paths, folder, busy, onSaved, onRenamed, onError }: { entries: FsEntry[]; paths: string[]; folder: string; busy: boolean; onSaved: () => Promise<void>; onRenamed: () => Promise<void>; onError: (error: string) => void }) {
  return (
    <>
      <Button variant="outline" disabled={busy || !paths.length || paths.length > 50} onClick={() => {
        try { window.location.assign("/app/runs?" + new URLSearchParams({ inputs: runInputSelection(paths), folder })); }
        catch (e) { onError(e instanceof Error ? e.message : "Could not prepare run inputs"); }
      }}>Start agent run with {paths.length} selected inputs</Button>
      <ReleaseHandoff entries={entries} onSaved={onSaved} />
      {paths.length > 0 && <SelectionClipboard paths={paths} />}
      {paths.length > 0 && <BatchRename entries={entries} onComplete={onRenamed} />}
    </>
  );
}

function ReleaseHandoff({ entries, onSaved }: { entries: HandoffArtifact[]; onSaved: () => Promise<void> }) {
  const [title, setTitle] = useState("Release handoff"), [notes, setNotes] = useState(""), [dirty, setDirty] = useState(false);
  const [annotations, setAnnotations] = useState<Record<string, string>>({}), [destination, setDestination] = useState("/release-handoff.md");
  const action = useAction();
  useBlocker({ shouldBlockFn: () => dirty && !window.confirm("Discard unsaved handoff notes and leave this page?"), enableBeforeUnload: dirty, disabled: !dirty });
  const result = useMemo(() => {
    try { return { text: releaseHandoff(title, notes, entries, annotations), error: "" }; }
    catch (e) { return { text: "", error: e instanceof Error ? e.message : "Cannot build handoff" }; }
  }, [title, notes, entries, annotations]);
  if (!entries.length) return (
    <Disclosure id="release-handoff"><DisclosureSummary>Release handoff</DisclosureSummary><p className="text-sm text-muted-foreground">Select files in the directory table to assemble a handoff. Notes in this tab are retained while you change your selection.</p></Disclosure>
  );
  return (
    <Disclosure id="release-handoff">
      <DisclosureSummary>Release handoff · {entries.length} artifacts</DisclosureSummary>
      <p className="text-sm text-muted-foreground">Build a Markdown handoff from up to 50 selected files. Include release context and notes for each artifact, then download or save a new file. Artifact paths stay private; no share links are created.</p>
      <Field label="Handoff title" maxLength={120} value={title} disabled={action.busy} onChange={(e) => { setTitle(e.target.value); setDirty(true); }} />
      <label className="grid gap-2 text-sm">Release context<Textarea value={notes} maxLength={8000} disabled={action.busy} onChange={(e) => { setNotes(e.target.value); setDirty(true); }} /></label>
      {entries.length <= 50 && (
        <div className="grid gap-3">
          {entries.map((file) => (
            <label key={file.path} className="grid gap-2 rounded-lg border p-3 text-sm">
              <span className="break-all font-mono">Notes for {file.path}</span>
              <Textarea rows={2} maxLength={2000} disabled={action.busy} value={annotations[file.path] ?? ""} onChange={(e) => { setAnnotations((old) => ({ ...old, [file.path]: e.target.value })); setDirty(true); }} />
            </label>
          ))}
        </div>
      )}
      <Disclosure>
        <DisclosureSummary>Handoff Markdown preview</DisclosureSummary>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">{result.text.slice(0, 16000)}</pre>
        <p className="text-xs text-muted-foreground">First 16,000 characters shown. Download and save include the complete handoff.</p>
      </Disclosure>
      <Button variant="outline" disabled={!!result.error || action.busy} onClick={() => { downloadText("release-handoff.md", result.text, "text/markdown"); setDirty(false); }}>Download handoff</Button>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { await saveBrowserText(destination, result.text, null, "text/markdown"); setDirty(false); action.setNotice("New handoff saved to " + destination); await onSaved(); }); }}>
        <Field label="New handoff file path" required value={destination} disabled={action.busy} onChange={(e) => setDestination(e.target.value)} />
        <Button disabled={!!result.error || action.busy}>Save new handoff</Button>
      </form>
      <p className="text-xs text-muted-foreground">Saving uses create-only checks and fails if the destination already exists. Notes are kept in this tab until downloaded or saved.</p>
      {(result.error || action.error) && <p role="alert">{result.error || action.error}</p>}
      {action.notice && <p role="status">{action.notice}</p>}
    </Disclosure>
  );
}

function SelectionClipboard({ paths }: { paths: string[] }) {
  const [format, setFormat] = useState<PathCopyFormat>("lines"), action = useAction();
  const result = useMemo(() => {
    try { return { value: selectionCopy(paths, format), error: "" }; }
    catch (e) { return { value: "", error: e instanceof Error ? e.message : "Cannot format paths" }; }
  }, [paths, format]);
  return (
    <Disclosure>
      <DisclosureSummary><Copy className="size-4" />Selection clipboard · {paths.length} files</DisclosureSummary>
      <label className="grid gap-2 text-sm">Path format<Select aria-label="Path copy format" value={format} onValueChange={(v) => setFormat(v as PathCopyFormat)}><SelectItem value="lines">One path per line</SelectItem><SelectItem value="json">JSON array</SelectItem><SelectItem value="shell">POSIX shell arguments</SelectItem></Select></label>
      <pre className="max-h-48 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap break-all">{result.value}</pre>
      <p className="text-xs text-muted-foreground">Copies paths only, including selections on other pages. Shell format quotes each argument for a POSIX shell; use JSON for other shells.</p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={!!result.error || action.busy || !paths.length} onClick={() => void action.run(async () => { await navigator.clipboard.writeText(result.value); action.setNotice(`${paths.length} paths copied.`); })}>Copy selected paths</Button>
        <Button variant="outline" disabled={!!result.error || !paths.length} onClick={() => downloadText("agfs-selected-paths." + (format === "json" ? "json" : "txt"), result.value, format === "json" ? "application/json" : "text/plain;charset=utf-8")}>Download path list</Button>
      </div>
      {(result.error || action.error) && <p role="alert" className="text-sm text-destructive">{result.error || "Clipboard unavailable. Download the list or copy from the preview."}</p>}
      {action.notice && <p role="status" className="text-sm">{action.notice}</p>}
    </Disclosure>
  );
}

function BatchRename({ entries, onComplete }: { entries: RenameEntry[]; onComplete: () => Promise<void> }) {
  const [options, setOptions] = useState({ prefix: "", suffix: "", find: "", replacement: "", preserveExtension: true });
  const [preview, setPreview] = useState<{ signature: string; changes: ReturnType<typeof renamePlan> } | null>(null);
  const action = useAction(), signature = JSON.stringify({ entries, options }), ready = preview?.signature === signature ? preview : null;
  return (
    <Disclosure>
      <DisclosureSummary>Rename selected files ({entries.length})</DisclosureSummary>
      <div className="mt-4 space-y-4">
        <p className="text-sm text-muted-foreground">Preview up to 50 files in this folder. Existing names and swaps are rejected. The whole batch succeeds or no files change.</p>
        {action.error && <p role="alert">{action.error}</p>}
        {action.notice && <p role="status">{action.notice}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          {(["prefix", "suffix", "find", "replacement"] as const).map((key) => <Field key={key} label={"Rename " + key} maxLength={255} disabled={action.busy} value={options[key]} onChange={(e) => setOptions({ ...options, [key]: e.target.value })} />)}
        </div>
        <label className="flex gap-2 text-sm"><input type="checkbox" checked={options.preserveExtension} disabled={action.busy} onChange={(e) => setOptions({ ...options, preserveExtension: e.target.checked })} />Preserve filename extensions</label>
        <Button disabled={action.busy} variant="outline" onClick={() => void action.run(async () => { setPreview(null); const changes = renamePlan(entries, options); await platform("/batch-rename", "POST", { changes, dryRun: true }); setPreview({ signature, changes }); })}>Preview renames</Button>
        {ready && (
          <>
            <ul className="max-h-64 space-y-2 overflow-auto text-sm">{ready.changes.map((c) => <li key={c.entryId} className="break-all"><span>{c.from}</span> → <strong>{c.to}</strong></li>)}</ul>
            <Button disabled={action.busy} onClick={() => void action.run(async () => { const r = await platform("/batch-rename", "POST", { changes: ready.changes, dryRun: false }); setPreview(null); action.setNotice(`Renamed ${r.renamed.length} files.`); await onComplete(); })}>Apply {ready.changes.length} renames</Button>
          </>
        )}
      </div>
    </Disclosure>
  );
}
