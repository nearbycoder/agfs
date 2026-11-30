// @ts-nocheck
import { createFileRoute } from "@tanstack/react-router";
import { shareListResponseSchema } from "@agfs/contracts";
import { useEffect, useEffectEvent, useState } from "react";
import { ShareReview } from "~/components/platform/ShareReview";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { shareStatus } from "~/lib/browser-helpers";
import { buildSeoHead, NOINDEX_ROBOTS, pageTitle } from "~/lib/seo";

export const Route = createFileRoute("/app/shares")({
  head: () => buildSeoHead({ title: pageTitle("Shares"), description: "Review signed AGFS preview links, open shared artifacts, and revoke access instantly when a task is done.", robots: NOINDEX_ROBOTS }),
  component: SharesPage,
});

function SharesPage() {
  const [shares, setShares] = useState<ReturnType<typeof shareListResponseSchema.parse>["shares"]>([]);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60000); return () => clearInterval(t); }, []);

  const refresh = useEffectEvent(async () => {
    const r = await fetch("/api/v1/shares"), payload = await r.json();
    if (!r.ok) throw new Error(payload.error ?? "Failed to load shares");
    setShares(shareListResponseSchema.parse(payload).shares);
  });
  useEffect(() => { void refresh().catch((c: unknown) => setError(c instanceof Error ? c.message : "Failed to load shares")); }, []);

  const activeCount = shares.filter((s) => shareStatus(s, now) === "active").length;
  return (
    <div className="space-y-6">
      <header className="workspace-page-heading">
        <h1 className="dashboard-title">Shares</h1>
        <p className="section-copy mt-2">Manage the links you've shared. Revoke access at any time.</p>
        <p className="mt-5 inline-flex items-center gap-2 text-sm font-medium"><span className="size-2 rounded-full bg-primary" />{activeCount} active links</p>
      </header>
      {error ? <Alert variant="destructive"><AlertTitle>Share request failed</AlertTitle><AlertDescription>{error}</AlertDescription></Alert> : null}
      <Card>
        <CardHeader><CardTitle>Issued shares</CardTitle><CardDescription>Find a link by file path, check its expiry, or revoke selected links.</CardDescription></CardHeader>
        <CardContent><ShareReview shares={shares} refresh={refresh} /></CardContent>
      </Card>
    </div>
  );
}
