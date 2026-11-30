import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ActivityExplorer } from "~/components/platform/ActivityExplorer";
import { Empty } from "~/components/platform/shared";
import { Button } from "~/components/ui/button";
import { CardDescription } from "~/components/ui/card";
import type { ActivityEvent } from "~/lib/browser-helpers";
import { buildSeoHead, NOINDEX_ROBOTS, pageTitle } from "~/lib/seo";

export const Route = createFileRoute("/app/activity")({
  component: ActivityPage,
  head: () => buildSeoHead({ title: pageTitle("Activity"), description: "Recent file and token activity.", robots: NOINDEX_ROBOTS }),
});

function ActivityPage() {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function load(next?: string, signal?: AbortSignal) {
    setBusy(true); setError("");
    try {
      const r = await fetch(`/api/v1/activity${next ? `?cursor=${encodeURIComponent(next)}` : ""}`, { signal }), v = await r.json();
      if (!r.ok) throw new Error(v.error);
      if (signal?.aborted) return;
      setEvents((old) => {
        if (!next) return v.events;
        const seen = new Set(old.map((e) => e.id));
        return [...old, ...v.events.filter((e: ActivityEvent) => !seen.has(e.id))].slice(0, 5000);
      });
      setCursor(v.nextCursor);
    } catch (e) { if (!signal?.aborted) setError(e instanceof Error ? e.message : "Could not load activity"); }
    finally { if (!signal?.aborted) setBusy(false); }
  }

  useEffect(() => { const c = new AbortController(); void load(undefined, c.signal); return () => c.abort(); }, []);

  return (
    <section className="workspace-page">
      <header className="workspace-page-heading">
        <h1 className="dashboard-title">Activity</h1>
        <CardDescription>File changes, downloads, previews, and shares from the last 90 days, identified by user or agent token.</CardDescription>
      </header>
      <div className="workspace-page-body">
        <Button disabled={busy} variant="outline" onClick={() => void load()}>Refresh</Button>
        {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        {!events.length ? <Empty loading={busy} text="No activity yet. File operations will appear here." /> : <ActivityExplorer events={events} />}
        {cursor && events.length < 5000 ? <Button disabled={busy} variant="outline" onClick={() => void load(cursor)}>Load older activity</Button> : null}
        {events.length >= 5000 ? <p className="text-sm text-muted-foreground">5,000 events loaded. Export or refresh before loading a different window.</p> : null}
      </div>
    </section>
  );
}
