import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { chooseReadme, readmeBlocks, type ReadmeBlock } from "~/lib/browser-helpers";
import { platform } from "./shared";

export function FolderReadme({ entries }: { entries: { name: string; path: string; kind: string; etag?: string | null }[] }) {
  const file = chooseReadme(entries), path = file?.path, etag = entries.find((e) => e.path === path)?.etag;
  const [open, setOpen] = useState(false), [raw, setRaw] = useState(false), [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<{ path: string; text: string; blocks: ReadmeBlock[] } | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(false);

  useEffect(() => {
    setData(null); setError("");
    if (!open || !path) return;
    const c = new AbortController(); setLoading(true);
    platform("/text?path=" + encodeURIComponent(path), "GET", undefined, c.signal)
      .then((d) => !c.signal.aborted && setData({ path: d.path, text: d.text, blocks: readmeBlocks(d.text) }))
      .catch((e) => !c.signal.aborted && setError(e instanceof Error ? e.message : "Could not load README"))
      .finally(() => !c.signal.aborted && setLoading(false));
    return () => c.abort();
  }, [path, etag, open, refresh]);

  if (!file) return null;
  return (
    <Disclosure open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <DisclosureSummary>Folder README · {file.name}</DisclosureSummary>
      <section aria-label="Folder README" className="mt-4 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <a className="text-sm underline" href={"/api/v1/fs/download?path=" + encodeURIComponent(file.path)}>Download README</a>
          <Button variant="outline" disabled={loading} onClick={() => setRefresh((n) => n + 1)}>Reload README</Button>
          <label className="flex gap-2 text-sm"><input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} />Show source</label>
        </div>
        {loading && <p role="status">Loading README…</p>}
        {error && <p role="alert">{error}</p>}
        {data && data.path === path && (
          <div className="max-h-96 overflow-auto break-words">
            {raw ? <pre className="whitespace-pre-wrap font-mono text-xs">{data.text}</pre> : (
              <div className="space-y-3">
                {data.blocks.length ? data.blocks.map((b, i) =>
                  b.kind === "heading" ? <h3 key={i} className={b.level === 1 ? "text-xl font-semibold" : "font-semibold"}>{b.text}</h3>
                  : b.kind === "code" ? <pre key={i} className="overflow-auto rounded-lg bg-muted p-3 text-xs">{b.text}</pre>
                  : b.kind === "list" ? <p key={i} className="pl-4 text-sm">• {b.text}</p>
                  : <p key={i} className="whitespace-pre-wrap text-sm">{b.text}</p>,
                ) : <p className="text-sm">This README is empty.</p>}
              </div>
            )}
          </div>
        )}
        <p className="text-xs text-muted-foreground">Basic Markdown headings, lists and code blocks. Embedded HTML, links and images are displayed as text.</p>
      </section>
    </Disclosure>
  );
}
