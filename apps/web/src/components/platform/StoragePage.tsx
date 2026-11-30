import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { FileLink } from "~/components/ui/file-link";
import { formatBytes } from "~/lib/browser-helpers";
import { Field, Page, platform, useAction } from "./shared";

type Insight = { path: string; summary: { bytes: number; files: number; folders: number }; types: { type: string; bytes: number; files: number }[]; largest: { id: string; path: string; size: number }[]; folders: { path: string; bytes: number; files: number }[]; generatedAt: number };
type DupGroup = { etag: string; size: number; count: number; extraBytes: number; files: { id: string; path: string }[] };

export function StoragePage() {
  const [path, setPath] = useState("/"), [data, setData] = useState<Insight | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(true), action = useAction();
  useEffect(() => {
    const c = new AbortController();
    void platform("/storage/insights", "GET", undefined, c.signal).then((v) => !c.signal.aborted && setData(v)).catch((e) => !c.signal.aborted && setError(e.message)).finally(() => !c.signal.aborted && setLoading(false));
    return () => c.abort();
  }, []);
  return (
    <Page title="Storage insights" description="Understand your live files. Retained versions, snapshots and unfinished uploads are excluded from this view; account usage includes retained storage." error={action.error || error}>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { setData(await platform("/storage/insights?path=" + encodeURIComponent(path))); setError(""); }); }}>
        <Field label="Folder path" required value={path} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy || loading}>Refresh insights</Button>
      </form>
      {loading && <p role="status">Loading storage insights…</p>}
      {data && (
        <div className="space-y-6">
          <p className="text-sm text-muted-foreground break-all">{data.path} · Updated {new Date(data.generatedAt).toLocaleString()}</p>
          <dl className="grid gap-3 sm:grid-cols-3">
            {([["Live file bytes", formatBytes(data.summary.bytes)], ["Files", data.summary.files], ["Folders", data.summary.folders]] as const).map(([label, value]) => <div key={label} className="rounded-xl border p-4"><dt className="text-sm text-muted-foreground">{label}</dt><dd className="mt-2 text-2xl font-semibold">{value}</dd></div>)}
          </dl>
          <section className="space-y-3">
            <h2 className="font-semibold">Content types · top 20 by bytes</h2>
            {data.types.map((t) => (
              <div key={t.type} className="space-y-1">
                <div className="flex flex-wrap justify-between gap-2 text-sm"><span className="font-mono break-all">{t.type}</span><span>{formatBytes(t.bytes)} · {t.files} files</span></div>
                <div className="h-2 rounded bg-accent"><div className="h-2 rounded bg-primary" style={{ width: `${Math.min(100, (100 * t.bytes) / Math.max(1, data.summary.bytes))}%` }} /></div>
              </div>
            ))}
            {!data.types.length && <p className="text-sm text-muted-foreground">No files in this folder.</p>}
          </section>
          <section><h2 className="font-semibold">Largest files · top 20</h2><ul className="divide-y">{data.largest.map((f) => <li key={f.id} className="flex flex-wrap justify-between gap-2 py-3"><FileLink path={f.path} kind="file" /><span>{formatBytes(f.size)}</span></li>)}</ul></section>
          <section>
            <h2 className="font-semibold">Folders · top 20 by directly stored bytes</h2>
            <p className="text-sm text-muted-foreground">Each file counts toward its immediate parent folder.</p>
            <ul className="divide-y">{data.folders.map((f) => <li key={f.path} className="flex flex-wrap justify-between gap-2 py-3"><FileLink path={f.path} kind="folder" /><span>{formatBytes(f.bytes)} · {f.files} files</span></li>)}</ul>
          </section>
          <DuplicateFinder key={data.path} initialPath={data.path} />
        </div>
      )}
    </Page>
  );
}

function DuplicateFinder({ initialPath }: { initialPath: string }) {
  const [path, setPath] = useState(initialPath), [searchedPath, setSearchedPath] = useState(""), [groups, setGroups] = useState<DupGroup[]>([]), [next, setNext] = useState<string | null>(null), action = useAction();
  const scan = async (cursor?: string) => {
    const d = await platform("/storage/duplicates?" + new URLSearchParams({ path: cursor ? searchedPath : path, ...(cursor ? { cursor } : {}) }));
    setGroups((old) => (cursor ? [...old, ...d.groups] : d.groups)); setNext(d.nextCursor); setSearchedPath(d.path);
  };
  return (
    <section className="space-y-4 rounded-xl border p-4" aria-label="Duplicate finder">
      <h2 className="font-semibold">Duplicate finder</h2>
      <p className="text-sm text-muted-foreground">Find nonempty files with matching stored checksums and byte sizes. These are duplicate candidates; review contents before deleting. Extra live bytes exclude one copy per group; retained versions and snapshots may continue using storage.</p>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(() => scan()); }}>
        <Field label="Duplicate search folder" required value={path} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy}>Find duplicates</Button>
      </form>
      {action.error && <p role="alert">{action.error}</p>}
      {searchedPath && <p role="status" className="text-sm break-all">{groups.length} groups loaded in {searchedPath} · {formatBytes(groups.reduce((s, g) => s + g.extraBytes, 0))} extra live bytes</p>}
      {searchedPath && !groups.length && <p className="text-sm text-muted-foreground">No matching checksum groups found.</p>}
      {groups.map((g) => (
        <Disclosure key={g.etag + ":" + g.size}>
          <DisclosureSummary className="cursor-pointer">{g.count} files · {formatBytes(g.size)} each · {formatBytes(g.extraBytes)} extra</DisclosureSummary>
          <p className="my-2 font-mono text-xs break-all">Checksum: {g.etag}</p>
          <ul className="space-y-2">{g.files.map((f) => <li key={f.id}><a className="font-mono text-sm underline break-all" href={"/api/v1/fs/download?path=" + encodeURIComponent(f.path)}>{f.path}</a></li>)}</ul>
          {g.count > g.files.length && <p className="mt-2 text-sm">Showing the first 50 paths. Narrow the folder to inspect additional files.</p>}
        </Disclosure>
      ))}
      {next && <Button disabled={action.busy} variant="outline" onClick={() => void action.run(() => scan(next))}>Load more duplicate groups</Button>}
    </section>
  );
}
