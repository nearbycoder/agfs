import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Empty } from "~/components/platform/shared";
import { Button } from "~/components/ui/button";
import { CardDescription } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { formatBytes } from "~/lib/browser-helpers";
import { buildSeoHead, NOINDEX_ROBOTS, pageTitle } from "~/lib/seo";

export const Route = createFileRoute("/app/recovery")({
  component: RecoveryPage,
  head: () => buildSeoHead({ title: pageTitle("Trash & versions"), description: "Recover deleted files and previous versions.", robots: NOINDEX_ROBOTS }),
});

type Item = { id: string; path: string; kind: string; reason: string; size: number | null; retainedAt: string; expiresAt: string };

function RecoveryPage() {
  const [reason, setReason] = useState("trash");
  const [path, setPath] = useState("/");
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<Item | null>(null);
  const [destination, setDestination] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setReason(params.get("reason") === "version" ? "version" : "trash");
    setPath(params.get("path") ?? "/");
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError(""); setLoading(true); setSelected(null);
    if (!cursor) setItems([]);
    fetch(`/api/v1/recovery?reason=${reason}&path=${encodeURIComponent(path)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { signal: controller.signal })
      .then(async (r) => {
        const v = await r.json();
        if (!r.ok) throw new Error(v.error);
        if (!controller.signal.aborted) { setItems((old) => (cursor ? [...old, ...v.items] : v.items)); setNextCursor(v.nextCursor); }
      })
      .catch((e) => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reason, path, refresh, cursor]);

  async function act(item: Item, purge = false) {
    if (purge && !window.confirm(`Permanently remove ${item.path} from recovery? This cannot be undone.`)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const r = await fetch(purge ? `/api/v1/recovery?id=${encodeURIComponent(item.id)}` : "/api/v1/recovery/restore", {
        method: purge ? "DELETE" : "POST", headers: { "content-type": "application/json" },
        body: purge ? undefined : JSON.stringify({ id: item.id, path: destination }),
      });
      const v = await r.json();
      if (!r.ok) throw new Error(v.error);
      setNotice(purge ? "Permanently removed." : `Restored to ${v.path}.`);
      setSelected(null); setCursor(null); setRefresh((n) => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : "Recovery failed"); }
    finally { setBusy(false); }
  }

  return (
    <section className="workspace-page">
      <header className="workspace-page-heading">
        <h1 className="dashboard-title">Trash & versions</h1>
        <CardDescription>Restore deleted files or earlier versions for 30 days. Retained files count toward storage. Restoring uses a vacant path and leaves existing files intact.</CardDescription>
      </header>
      <div className="workspace-page-body">
        <div className="flex flex-wrap gap-3">
          {(["trash", "version"] as const).map((r) => (
            <Button key={r} aria-pressed={reason === r} variant={reason === r ? "default" : "outline"} onClick={() => { setCursor(null); setReason(r); }}>
              {r === "trash" ? "Trash" : "Previous versions"}
            </Button>
          ))}
        </div>
        <label className="block space-y-2">
          <span className="section-label">File or folder path</span>
          <Input value={path} onChange={(e) => { setCursor(null); setPath(e.target.value); }} />
        </label>
        {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        {notice ? <p role="status">{notice}</p> : null}
        {selected ? (
          <form className="detail-surface space-y-3" onSubmit={(e) => { e.preventDefault(); void act(selected); }}>
            <p className="font-medium">Restore {selected.path}</p>
            <label className="block space-y-2"><span className="section-label">Restore to vacant path</span><Input required value={destination} onChange={(e) => setDestination(e.target.value)} /></label>
            <div className="flex gap-2"><Button disabled={busy || loading} type="submit">Restore</Button><Button type="button" variant="ghost" onClick={() => setSelected(null)}>Cancel</Button></div>
          </form>
        ) : null}
        {!items.length ? <Empty loading={loading} text={`No retained ${reason === "trash" ? "deleted files" : "versions"} at this path.`} /> : (
          <div className="divide-y">
            {items.map((item) => (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-4 py-4">
                <div className="min-w-0">
                  <p className="font-mono text-sm break-all">{item.path}</p>
                  <p className="section-copy">{formatBytes(item.size)} · Saved {new Date(item.retainedAt).toLocaleString()} · Expires {new Date(item.expiresAt).toLocaleDateString()}</p>
                </div>
                <div className="flex gap-2">
                  <Button disabled={busy || loading} variant="outline" onClick={() => { setSelected(item); setDestination(item.reason === "version" ? `${item.path}.restored` : item.path); }}>Restore…</Button>
                  <Button disabled={busy || loading} variant="ghost" onClick={() => void act(item, true)}>Delete forever</Button>
                </div>
              </div>
            ))}
          </div>
        )}
        {nextCursor ? <Button variant="outline" onClick={() => setCursor(nextCursor)}>Load older items</Button> : null}
      </div>
    </section>
  );
}
