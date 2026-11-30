// @ts-nocheck
import { createFileRoute } from "@tanstack/react-router";
import { listEntriesResponseSchema, successResponseSchema, uploadResumable } from "@agfs/contracts";
import { ArrowUp, Copy, Download, FileArchive, FileCode, FileImage, FileSpreadsheet, FileText, Folder, FolderPlus, Link2, MoveRight, Trash2, Upload } from "lucide-react";
import type { ChangeEvent, FormEvent } from "react";
import { lazy, startTransition, Suspense, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { FileProperties } from "~/components/platform/FileProperties";
import { FolderReadme } from "~/components/platform/FolderReadme";
import { DetailSurface, LoadingState } from "~/components/platform/shared";
import { ActionMenu, ActionMenuItem } from "~/components/ui/action-menu";
import { AdvancedSettings } from "~/components/ui/advanced-settings";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button, buttonVariants } from "~/components/ui/button";
import { Card, CardContent, CardDescription } from "~/components/ui/card";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Input } from "~/components/ui/input";
import { Select, SelectItem } from "~/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { browserTaskPool, cn, filterDirectory, formatBytes, prepareDirectory, type DirectorySort } from "~/lib/browser-helpers";
import { buildSeoHead, NOINDEX_ROBOTS, pageTitle } from "~/lib/seo";

const FileSelectionTools = lazy(() => import("~/components/platform/FileSelectionTools").then((m) => ({ default: m.FileSelectionTools })));
const FileAdvancedTools = lazy(() => import("~/components/platform/FileAdvancedTools").then((m) => ({ default: m.FileAdvancedTools })));

export const Route = createFileRoute("/app/files")({
  validateSearch: (search: Record<string, unknown>): { path?: string } => ({ path: typeof search.path === "string" && search.path.startsWith("/") ? search.path : "/" }),
  head: () => buildSeoHead({ title: pageTitle("Files"), description: "Browse private AGFS folders, upload artifacts, and create expiring download links from one workspace.", robots: NOINDEX_ROBOTS }),
  component: FilesPage,
});

const joinPath = (base: string, name: string) => (base === "/" ? `/${name}` : `${base}/${name}`);
const downloadHref = (path: string) => `/api/v1/fs/download?path=${encodeURIComponent(path)}`;
const triggerDownload = (path: string) => {
  const link = document.createElement("a");
  link.href = downloadHref(path); link.rel = "noreferrer"; document.body.appendChild(link); link.click(); link.remove();
};
async function postFs(url: string, body: unknown, fallback: string) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? fallback);
  return payload;
}

function EntryIcon({ name }: { name: string }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const Icon = ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"].includes(ext) ? FileImage
    : ["csv", "tsv", "xlsx"].includes(ext) ? FileSpreadsheet
    : ["json", "js", "ts", "py", "html", "css", "yaml", "yml"].includes(ext) ? FileCode
    : ["zip", "gz", "tar", "7z"].includes(ext) ? FileArchive : FileText;
  return <Icon className="size-4 text-foreground" />;
}

function FilesPage() {
  const propertiesOpened = useRef(false);
  const request = useRef<AbortController | null>(null);
  const [propertyPath, setPropertyPath] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const [sort, setSort] = useState<DirectorySort>("name");
  const [page, setPage] = useState(0);
  const path = Route.useSearch().path ?? "/";
  const navigate = Route.useNavigate();
  const setPath = (nextPath: string) => { void navigate({ search: { path: nextPath } }); };
  const [loading, setLoading] = useState(true);
  const [entries, setEntries] = useState<Array<ReturnType<typeof listEntriesResponseSchema.parse>["entries"][number]>>([]);
  const [folderName, setFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedShare, setCopiedShare] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [sharePath, setSharePath] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const refreshEntries = useEffectEvent(async (nextPath: string) => {
    if (nextPath !== path) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setError(null);
    try {
      const response = await fetch(`/api/v1/fs/list?path=${encodeURIComponent(nextPath)}`, { signal: controller.signal });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Failed to load entries");
      const parsed = listEntriesResponseSchema.parse(payload);
      if (!controller.signal.aborted) setEntries(parsed.entries);
    } catch (cause) {
      if (!controller.signal.aborted) { setError(cause instanceof Error ? cause.message : "Failed to load entries"); setEntries([]); }
    } finally { if (!controller.signal.aborted) setLoading(false); }
  });

  useEffect(() => {
    setEntries([]); setQuery(""); setPage(0); setSelectedPaths([]);
    void refreshEntries(path);
    return () => request.current?.abort();
  }, [path]);

  useEffect(() => {
    const filePaths = new Set(entries.filter((e) => e.kind === "file").map((e) => e.path));
    setSelectedPaths((cur) => { const next = cur.filter((p) => filePaths.has(p)); return next.length === cur.length ? cur : next; });
  }, [entries]);

  const breadcrumbItems = useMemo(() => {
    const segs = path.split("/").filter(Boolean);
    return [{ label: "All files", value: "/" }, ...segs.map((label, i) => ({ label, value: `/${segs.slice(0, i + 1).join("/")}` }))];
  }, [path]);

  const prepared = useMemo(() => prepareDirectory(entries, sort), [entries, sort]);
  const { folderCount, fileCount, totalBytes } = prepared;
  const deferredQuery = useDeferredValue(query);
  const filtering = deferredQuery !== query;
  const matchingEntries = useMemo(() => filterDirectory(prepared, deferredQuery, kindFilter), [prepared, deferredQuery, kindFilter]);
  const pages = Math.max(1, Math.ceil(matchingEntries.length / 100));
  const currentPage = Math.min(page, pages - 1);
  const pageEntries = useMemo(() => matchingEntries.slice(currentPage * 100, currentPage * 100 + 100), [matchingEntries, currentPage]);
  const selected = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const selectedEntries = useMemo(() => entries.filter((e) => e.kind === "file" && selected.has(e.path)), [entries, selected]);
  const propertyEntry = propertyPath ? prepared.byPath.get(propertyPath) : undefined;
  const visibleFiles = pageEntries.filter((e) => e.kind === "file");
  const allVisibleFilesSelected = visibleFiles.length > 0 && visibleFiles.every((e) => selected.has(e.path));

  async function mutate(action: () => Promise<void>) {
    setIsBusy(true); setError(null);
    try { await action(); await refreshEntries(path); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setIsBusy(false); }
  }

  async function handleCreateFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!folderName.trim()) return;
    await mutate(async () => {
      successResponseSchema.parse(await postFs("/api/v1/fs/mkdir", { path: joinPath(path, folderName.trim()) }, "Failed to create folder"));
      setFolderName(""); setCreatingFolder(false);
    });
  }

  const handleDelete = (targetPath: string, recursive = false) =>
    mutate(async () => { successResponseSchema.parse(await postFs("/api/v1/fs/delete", { path: targetPath, recursive }, "Failed to delete entry")); });

  async function handleMove(from: string) {
    const to = window.prompt("Move to path", from);
    if (to && to !== from) await mutate(async () => { successResponseSchema.parse(await postFs("/api/v1/fs/move", { from, to }, "Failed to move entry")); });
  }

  async function handleShare(targetPath: string, approvedEtag?: string) {
    const response = await fetch("/api/v1/shares", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: targetPath, ttl: "15m", approvedEtag }) });
    const payload = await response.json();
    if (!response.ok) {
      if (payload.code === "secret_review_required") {
        const findings = payload.findings.map((f: any) => `${f.type} at line ${f.line}`).join("\n");
        if (window.confirm(`Potential secrets in ${targetPath}\n${findings}\n\nReview the file first. Do you explicitly approve making this version public?`))
          return handleShare(targetPath, payload.etag);
      }
      setError(payload.error ?? "Failed to create share"); return;
    }
    setCopiedShare(false); setShareUrl(payload.share.url); setSharePath(targetPath);
  }

  async function handleUpload(event: ChangeEvent<HTMLInputElement>) {
    const inputElement = event.currentTarget, files = inputElement.files;
    if (!files?.length) return;
    await mutate(async () => {
      await browserTaskPool(Array.from(files), async (file) => {
        const remotePath = joinPath(path, file.name);
        await uploadResumable({
          path: remotePath, ifMatch: prepared.byPath.get(remotePath)?.etag ?? null,
          contentType: file.type || "application/octet-stream", size: file.size,
          fingerprint: `${file.size}:${file.lastModified}:${file.name}`, request: fetch,
          read: (s, e) => file.slice(s, e).arrayBuffer(),
          progress: (bytes) => setUploadProgress(`${file.name}: ${file.size ? Math.round((bytes / file.size) * 100) : 100}%`),
        });
      }, { concurrency: 3 });
      inputElement.value = ""; setUploadProgress(null);
    });
  }

  async function handleCopyShare() {
    if (!shareUrl) return;
    try { await navigator.clipboard.writeText(shareUrl); setCopiedShare(true); }
    catch { setError("Could not copy the link. Select and copy the URL instead."); }
  }

  const toggleSelection = (targetPath: string) =>
    setSelectedPaths((cur) => cur.includes(targetPath) ? cur.filter((p) => p !== targetPath) : [...cur, targetPath]);
  const toggleSelectAll = () =>
    setSelectedPaths((old) => allVisibleFilesSelected
      ? old.filter((p) => !visibleFiles.some((e) => e.path === p))
      : [...new Set([...old, ...visibleFiles.map((e) => e.path)])]);
  const handleDownloadSelected = () => selectedPaths.forEach((p, i) => window.setTimeout(() => triggerDownload(p), i * 180));

  return (
    <div className="workspace-page files-page">
      <header className="files-heading">
        <div>
          <div className="files-heading-grid">
            <div className="space-y-3">
              <h1 className="dashboard-title">Files</h1>
              <CardDescription className="max-w-2xl">All your agent artifacts, organized in one place.</CardDescription>
            </div>
            <div className="files-heading-actions flex flex-wrap gap-2">
              <Button disabled={isBusy} className={path === "/" ? "hidden" : undefined} onClick={() => startTransition(() => setPath(path.slice(0, path.lastIndexOf("/")) || "/"))} type="button" variant="outline">
                <ArrowUp className="size-4" />Up one level
              </Button>
              <label className={cn(buttonVariants({ variant: "default" }), "cursor-pointer relative focus-within:ring-2 focus-within:ring-ring")}>
                <Upload className="size-4" />Upload files
                <input disabled={isBusy} className="sr-only" multiple onChange={handleUpload} type="file" />
              </label>
              <Button type="button" variant="outline" id="new-folder-trigger" aria-expanded={creatingFolder} aria-controls="create-folder-panel" onClick={() => setCreatingFolder((o) => !o)}>
                <FolderPlus className="size-4" />New folder
              </Button>
              {selectedPaths.length ? (
                <Button disabled={!selectedPaths.length} onClick={handleDownloadSelected} type="button" variant="outline">
                  <Download className="size-4" />Download selected ({selectedPaths.length})
                </Button>
              ) : null}
            </div>
          </div>
          <div className="files-location">
            <div className="file-breadcrumbs flex flex-wrap items-center gap-2 break-all text-sm text-muted-foreground">
              {breadcrumbItems.map((item, index) => (
                <div className="flex items-center gap-2" key={item.value}>
                  {index > 0 ? <span className="text-muted-foreground">/</span> : null}
                  <button className={cn("rounded-md px-2 py-1 transition-colors", item.value === path ? "bg-accent text-accent-foreground" : "hover:bg-muted hover:text-foreground")} onClick={() => setPath(item.value)} type="button">
                    {item.label}
                  </button>
                </div>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {folderCount} {folderCount === 1 ? "folder" : "folders"} <span className="mx-2">·</span> {fileCount} {fileCount === 1 ? "file" : "files"} <span className="mx-2">·</span> {formatBytes(totalBytes)} in this folder
            </p>
          </div>
        </div>
      </header>

      {creatingFolder ? (
        <Disclosure id="create-folder-panel" open={creatingFolder} onToggle={(e) => { setCreatingFolder(e.currentTarget.open); if (!e.currentTarget.open) document.getElementById("new-folder-trigger")?.focus(); }} hidden={!creatingFolder}>
          <DisclosureSummary>Create a folder</DisclosureSummary>
          <form className="space-y-3" onSubmit={handleCreateFolder}>
            <div className="space-y-2">
              <label className="section-label" htmlFor="folder-name">New folder</label>
              <Input autoFocus required id="folder-name" onChange={(e) => setFolderName(e.target.value)} placeholder="screenshots" value={folderName} />
            </div>
            <Button disabled={isBusy} type="submit" variant="outline"><FolderPlus className="size-4" />Create folder</Button>
          </form>
        </Disclosure>
      ) : null}
      {uploadProgress ? <p className="section-copy" role="status">{uploadProgress}</p> : null}
      {previewUrl ? (
        <DetailSurface key={previewUrl} label="Preview ready">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <a className="underline" href={previewUrl} target="_blank" rel="noopener noreferrer">Open isolated preview (expires in 5 minutes)</a>
            <Button variant="ghost" size="sm" onClick={() => setPreviewUrl(null)}>Dismiss preview</Button>
          </div>
        </DetailSurface>
      ) : null}
      {shareUrl ? (
        <DetailSurface key={shareUrl} label="Share link ready">
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-semibold">Share link ready</h2>
            <Button variant="ghost" size="sm" onClick={() => setShareUrl(null)}>Dismiss link</Button>
          </div>
          <div className="mt-3 space-y-3">
            {sharePath ? <p className="text-sm font-medium text-foreground">{sharePath}</p> : null}
            <a className="block break-all text-sm leading-6 text-foreground underline decoration-border underline-offset-4" href={shareUrl} rel="noreferrer" target="_blank">{shareUrl}</a>
            <div className="flex flex-wrap gap-2">
              <Button onClick={handleCopyShare} size="sm" type="button" variant="outline"><Copy className="size-4" />{copiedShare ? "Copied" : "Copy link"}</Button>
              {sharePath ? <Button asChild size="sm" type="button" variant="outline"><a href={downloadHref(sharePath)}><Download className="size-4" />Download file</a></Button> : null}
              <Button asChild size="sm" variant="ghost"><a href={shareUrl} rel="noreferrer" target="_blank">Open</a></Button>
            </div>
          </div>
        </DetailSurface>
      ) : null}
      {error ? <Alert variant="destructive"><AlertTitle>Request failed</AlertTitle><AlertDescription>{error}</AlertDescription></Alert> : null}
      {propertyEntry ? (
        <FileProperties key={propertyPath} entry={propertyEntry} onClose={() => { setPropertyPath(null); document.getElementById("file-menu-" + propertyEntry.id)?.focus(); }} />
      ) : null}
      <div hidden={!selectedPaths.length}>
        <AdvancedSettings lazy title="Selection tools" summary={`${selectedPaths.length} selected · Copy paths, rename files, or prepare a handoff`}>
          <Suspense fallback={<LoadingState label="Opening selection tools" />}>
            <FileSelectionTools entries={selectedEntries} paths={selectedPaths} folder={path} busy={isBusy} onError={setError} onSaved={() => refreshEntries(path)} onRenamed={async () => { await refreshEntries(path); setSelectedPaths([]); }} />
          </Suspense>
        </AdvancedSettings>
      </div>
      <Card className="directory-card">
        <CardContent className="space-y-4 pt-4 sm:pt-5">
          <div className="file-filters grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_11rem]">
            <label className="col-span-2 grid gap-2 text-sm sm:col-span-1">
              <span className="sr-only">Filter this folder</span>
              <Input value={query} placeholder="Filter by name or path…" onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
            </label>
            <label className="grid gap-2 text-sm">
              <span className="sr-only">Show</span>
              <Select aria-label="Entry types" value={kindFilter} onValueChange={(v) => { setKindFilter(v); setPage(0); }}>
                <SelectItem value="">All entries</SelectItem>
                <SelectItem value="file">Files</SelectItem>
                <SelectItem value="folder">Folders</SelectItem>
              </Select>
            </label>
            <label className="grid gap-2 text-sm">
              <span className="sr-only">Sort</span>
              <Select aria-label="Sort entries" value={sort} onValueChange={(v) => { setSort(v as DirectorySort); setPage(0); }}>
                <SelectItem value="name">Name A–Z</SelectItem>
                <SelectItem value="name-desc">Name Z–A</SelectItem>
                <SelectItem value="size">Largest first</SelectItem>
                <SelectItem value="updated">Recently updated</SelectItem>
              </Select>
            </label>
          </div>
          <p role="status" className="text-xs text-muted-foreground">
            {matchingEntries.length} {matchingEntries.length === 1 ? "item" : "items"}
            {selectedPaths.length ? ` · ${selectedPaths.length} selected` : ""}
            {filtering ? " · Filtering…" : ""}
          </p>
          {loading ? <LoadingState label="Loading folder" /> : entries.length === 0 ? (
            <div className="empty-state flex flex-col items-center justify-center px-6 py-16 text-center">
              <Folder className="size-6 text-muted-foreground" />
              <p className="mt-4 text-sm font-medium text-foreground">{error ? "Folder could not be loaded" : "This folder is empty"}</p>
              <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">Upload files, create a folder, or move back up to browse a different part of the namespace.</p>
            </div>
          ) : (
            <Table className="file-table" aria-label="Directory contents" aria-busy={filtering}>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-14"><input aria-label="Select all files on this page" checked={allVisibleFilesSelected} disabled={filtering} className="size-4 rounded border-input accent-primary" onChange={toggleSelectAll} type="checkbox" /></TableHead>
                  <TableHead>Name</TableHead><TableHead>Type</TableHead><TableHead>Size</TableHead><TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pageEntries.map((entry) => (
                  <TableRow key={entry.id} data-selected={selected.has(entry.path)}>
                    <TableCell>
                      {entry.kind === "file" ? <input aria-label={`Select ${entry.name}`} checked={selected.has(entry.path)} disabled={filtering} className="size-4 rounded border-input accent-primary" onChange={() => toggleSelection(entry.path)} type="checkbox" /> : null}
                    </TableCell>
                    <TableCell className="min-w-[160px]">
                      {entry.kind === "folder" ? (
                        <button className="flex items-start gap-3 text-left" onClick={() => setPath(entry.path)} type="button">
                          <span className="rounded-xl border border-border bg-muted p-2"><Folder className="size-4 text-foreground" /></span>
                          <span><span className="block font-medium text-foreground">{entry.name}</span><span className="entry-path block text-xs text-muted-foreground">{entry.path}</span></span>
                        </button>
                      ) : (
                        <a className="group flex items-start gap-3 rounded-xl transition-colors hover:text-foreground" href={downloadHref(entry.path)}>
                          <span className="rounded-xl border border-border bg-muted p-2"><EntryIcon name={entry.name} /></span>
                          <span><span className="block font-medium text-foreground underline decoration-transparent underline-offset-4 transition-colors group-hover:decoration-current">{entry.name}</span><span className="entry-path block text-xs text-muted-foreground">{entry.path}</span></span>
                        </a>
                      )}
                    </TableCell>
                    <TableCell><Badge variant={entry.kind === "folder" ? "secondary" : "outline"}>{entry.kind}</Badge></TableCell>
                    <TableCell>{formatBytes(entry.size, { nullLabel: "Folder" })}</TableCell>
                    <TableCell>
                      <div className="flex justify-end">
                        <ActionMenu triggerId={"file-menu-" + entry.id} label={`Actions for ${entry.name}`} disabled={isBusy} onCloseAutoFocus={(e) => {
                          if (propertiesOpened.current) { e.preventDefault(); propertiesOpened.current = false; document.querySelector<HTMLElement>('[aria-label="File properties"]')?.focus({ preventScroll: true }); }
                        }}>
                          <ActionMenuItem onSelect={() => { propertiesOpened.current = true; setPropertyPath(entry.path); }}>Properties</ActionMenuItem>
                          {entry.kind === "file" ? <>
                            <ActionMenuItem asChild><Button size="sm" variant="ghost" disabled={isBusy} onClick={() => mutate(async () => { setPreviewUrl(null); setPreviewUrl((await postFs("/api/v1/fs/preview", { path: entry.path }, "Preview failed")).url); })}>Preview</Button></ActionMenuItem>
                            <ActionMenuItem asChild><Button asChild size="sm" variant="ghost"><a href={`/app/recovery?reason=version&path=${encodeURIComponent(entry.path)}`}>Versions</a></Button></ActionMenuItem>
                            <ActionMenuItem asChild><Button asChild size="sm" variant="ghost"><a href={downloadHref(entry.path)}><Download className="size-4" />Download</a></Button></ActionMenuItem>
                            <ActionMenuItem asChild><Button onClick={() => handleShare(entry.path)} size="sm" type="button" variant="ghost"><Link2 className="size-4" />Share</Button></ActionMenuItem>
                          </> : null}
                          <ActionMenuItem asChild><Button onClick={() => handleMove(entry.path)} size="sm" type="button" variant="ghost"><MoveRight className="size-4" />Move</Button></ActionMenuItem>
                          <ActionMenuItem asChild><Button onClick={() => handleDelete(entry.path, entry.kind === "folder")} size="sm" type="button" variant="ghost"><Trash2 className="size-4 text-destructive" />Move to trash</Button></ActionMenuItem>
                        </ActionMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {!loading && !!entries.length && !matchingEntries.length ? (
            <p className="empty-state rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">No entries match. Clear the name or type filter to show more.</p>
          ) : null}
          {pages > 1 ? (
            <nav aria-label="Directory pages" className="flex flex-wrap items-center gap-3">
              <Button variant="outline" disabled={filtering || currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous entries</Button>
              <span className="text-sm">Page {currentPage + 1} of {pages}</span>
              <Button variant="outline" disabled={filtering || currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>Next entries</Button>
            </nav>
          ) : null}
        </CardContent>
      </Card>
      <div className="grid gap-5">
        <FolderReadme entries={entries} />
        <AdvancedSettings lazy title="Advanced file tools" summary="Open a folder by path, upload a folder, or export a file listing.">
          <Suspense fallback={<LoadingState label="Opening file tools" />}>
            <FileAdvancedTools entries={matchingEntries} page={pageEntries} folder={path} loading={loading} filtering={filtering} onNavigate={setPath} onComplete={() => refreshEntries(path)} />
          </Suspense>
        </AdvancedSettings>
      </div>
    </div>
  );
}
