import { memo, useEffect, useRef, useState } from "react";
import type { FsEntry } from "@agfs/contracts";
import { useBlocker } from "@tanstack/react-router";
import { Download, FolderInput } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Select, SelectItem } from "~/components/ui/select";
import { createFrameBatch, directoryExport, downloadText, folderTarget, folderUploadPlan, formatBytes, uploadFolderItems, type FolderTransferItem as Item } from "~/lib/browser-helpers";
import { Field, useAction } from "./shared";

export function FileAdvancedTools({ folder, entries, page, loading, filtering, onNavigate, onComplete }: { folder: string; entries: FsEntry[]; page: FsEntry[]; loading: boolean; filtering: boolean; onNavigate: (path: string) => void; onComplete: () => Promise<void> }) {
  return <><GoToFolder path={folder} onNavigate={onNavigate} /><FolderUpload destination={folder} onComplete={onComplete} />{!loading && <DirectoryExport entries={entries} page={page} folder={folder} disabled={filtering} />}</>;
}

function GoToFolder({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const [value, setValue] = useState(path), action = useAction();
  useEffect(() => setValue(path), [path]);
  return (
    <Disclosure>
      <DisclosureSummary><FolderInput className="size-4" />Go to a folder</DisclosureSummary>
      <form className="space-y-3" onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const target = folderTarget(value);
          if (target !== "/") {
            const r = await fetch("/api/v1/fs/list?path=" + encodeURIComponent(target.slice(0, target.lastIndexOf("/")) || "/")), res = await r.json();
            if (!r.ok) throw new Error(res.error ?? "Could not open folder");
            const entry = res.entries.find((item: { path: string; kind: string }) => item.path === target);
            if (!entry) throw new Error("No accessible folder exists at that path.");
            if (entry.kind !== "folder") throw new Error("That path is a file. Enter its parent folder instead.");
          }
          onNavigate(target);
        });
      }}>
        <Field label="Folder to open" required disabled={action.busy} value={value} onChange={(e) => setValue(e.target.value)} placeholder="/projects/release" maxLength={4096} />
        <div className="flex flex-wrap gap-2">
          <Button disabled={action.busy}>Open folder</Button>
          <Button type="button" variant="outline" disabled={action.busy || path === "/"} onClick={() => onNavigate(path.slice(0, path.lastIndexOf("/")) || "/")}>Parent folder</Button>
          <Button type="button" variant="ghost" disabled={action.busy || path === "/"} onClick={() => onNavigate("/")}>Workspace root</Button>
        </div>
        <p className="text-xs text-muted-foreground">Use a full path. Browser Back and Forward retrace folder navigation.</p>
        {action.error && <p role="alert" className="text-sm text-destructive">{action.error}</p>}
      </form>
    </Disclosure>
  );
}

const UploadRow = memo(function UploadRow({ item }: { item: Item }) {
  return <li className="break-all py-2"><strong>{item.path}</strong> · {item.status}{item.status === "uploading" ? " " + Math.round((item.bytes / Math.max(1, item.file.size)) * 100) + "%" : ""}{item.error && <p className="text-destructive">{item.error}</p>}</li>;
});

function FolderUpload({ destination, onComplete }: { destination: string; onComplete: () => Promise<void> }) {
  const [items, setItems] = useState<Item[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState(""), [target, setTarget] = useState("");
  const active = useRef<AbortController | null>(null), updates = useRef<ReturnType<typeof createFrameBatch<string, Item>> | null>(null);
  const pause = useRef(false), pauseReason = useRef(""), complete = useRef(onComplete);
  useEffect(() => {
    updates.current = createFrameBatch<string, Item>((patches) => setItems((old) => old.map((item) => (patches.has(item.path) ? { ...item, ...patches.get(item.path) } : item))));
    return () => { active.current?.abort(); updates.current?.dispose(); };
  }, []);
  useEffect(() => { complete.current = onComplete; }, [onComplete]);
  const pending = items.some((i) => i.status !== "done");
  useBlocker({ shouldBlockFn: () => busy || (pending && !window.confirm("Discard this folder upload selection? Completed files remain uploaded.")), enableBeforeUnload: busy || pending, disabled: !busy && !pending });

  async function run() {
    if (active.current) return;
    const c = new AbortController();
    active.current = c; setBusy(true); setError(""); setNotice(""); pause.current = false; pauseReason.current = "";
    try {
      await uploadFolderItems(items, { signal: c.signal, shouldStop: () => pause.current, pause: (reason) => { pause.current = true; pauseReason.current = reason; }, update: (p, v) => updates.current?.push(p, v) });
      c.signal.throwIfAborted(); updates.current?.flush();
      setNotice(pause.current ? pauseReason.current || "Paused. Resume pending uploads when ready." : "Upload pass finished. Failed files can be retried; completed files are skipped.");
      await complete.current();
    } catch (e) { if (!c.signal.aborted) setError(e instanceof Error ? e.message : "Could not refresh folder"); }
    finally { if (active.current === c) active.current = null; if (!c.signal.aborted) { updates.current?.flush(); setBusy(false); } }
  }
  const total = items.reduce((n, i) => n + i.file.size, 0), uploaded = items.reduce((n, i) => n + i.bytes, 0);
  const done = items.filter((i) => i.status === "done").length, failed = items.filter((i) => i.status === "failed").length;
  return (
    <Disclosure>
      <DisclosureSummary>Upload a folder</DisclosureSummary>
      <section className="mt-4 space-y-4" aria-label="Folder upload">
        <p className="text-sm text-muted-foreground">Choose up to 500 files in one folder. The selected folder and subfolders are preserved under {destination}. Existing files are never replaced. Empty directories are not included by the browser. Keep this page open while uploading.</p>
        <label className="grid gap-2 text-sm">
          Choose folder
          <input type="file" multiple {...{ webkitdirectory: "" }} disabled={busy} onChange={(e) => {
            const files = Array.from(e.target.files ?? []); e.target.value = "";
            if (!files.length || (pending && !window.confirm("Replace the pending folder selection? Completed files remain uploaded."))) return;
            try { setItems(folderUploadPlan(files, destination).map((p) => ({ ...p, status: "queued", bytes: 0 }))); setTarget(destination); setError(""); setNotice(""); }
            catch (err) { setError(err instanceof Error ? err.message : "Invalid folder selection"); }
          }} />
        </label>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {items.length > 0 && (
          <>
            <p className="break-all text-sm">Destination fixed for this batch: {target} · {items.length} files · {formatBytes(total)}</p>
            <p role="status" className="text-sm">{done} completed · {failed} failed · {formatBytes(uploaded)} / {formatBytes(total)} transferred</p>
            <progress className="w-full" aria-label="Folder upload progress" max={Math.max(1, total)} value={uploaded} />
            <div className="flex flex-wrap gap-3">
              <Button disabled={busy || !pending} onClick={() => void run()}>{failed ? "Retry failed and pending files" : done ? "Resume pending uploads" : "Upload selected folder"}</Button>
              {busy ? <Button variant="outline" onClick={() => { pause.current = true; setNotice("Pausing after active files finish."); }}>Pause after active files</Button>
                : <Button variant="outline" onClick={() => { if (!pending || window.confirm("Clear this upload selection? Uploaded files remain unchanged.")) { setItems([]); setNotice(""); } }}>Clear upload selection</Button>}
            </div>
            <ul className="max-h-80 divide-y overflow-auto text-sm">{items.map((item) => <UploadRow key={item.path} item={item} />)}</ul>
          </>
        )}
      </section>
    </Disclosure>
  );
}

function DirectoryExport({ entries, page, folder, disabled = false }: { entries: FsEntry[]; page: FsEntry[]; folder: string; disabled?: boolean }) {
  const [scope, setScope] = useState("matching"), action = useAction(), chosen = scope === "page" ? page : entries;
  const save = (format: "json" | "csv") => void action.run(async () => {
    downloadText("agfs-inventory." + format, (format === "csv" ? "\ufeff" : "") + directoryExport(chosen, folder, format), format === "csv" ? "text/csv;charset=utf-8" : "application/json");
    action.setNotice(`Downloaded ${chosen.length} inventory entries.`);
  });
  return (
    <Disclosure>
      <DisclosureSummary><Download className="size-4" />Export directory inventory</DisclosureSummary>
      <label className="grid gap-2 text-sm">Inventory scope<Select aria-label="Inventory scope" value={scope} onValueChange={setScope}><SelectItem value="matching">All matching entries ({entries.length})</SelectItem><SelectItem value="page">Current page ({page.length})</SelectItem></Select></label>
      <p className="text-sm text-muted-foreground">Export names, paths, types, byte sizes, revisions and timestamps. This lists the current folder only; it does not include file contents or nested folders’ contents. Current filters and sorting apply.</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={action.busy || disabled} onClick={() => save("json")}>Download inventory JSON</Button>
        <Button variant="outline" disabled={action.busy || disabled} onClick={() => save("csv")}>Download inventory CSV</Button>
      </div>
      <p className="text-xs text-muted-foreground">CSV cells are quoted and protected against spreadsheet formulas. Limits: 10,000 entries and 8 MiB.</p>
      {action.error && <p role="alert" className="text-sm text-destructive">{action.error}</p>}
      {action.notice && <p role="status" className="text-sm">{action.notice}</p>}
    </Disclosure>
  );
}
