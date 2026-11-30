import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { formatBytes } from "~/lib/browser-helpers";
import { Empty, Field, Page, platform, useAction, useData } from "./shared";

export function BudgetsPage() {
  const data = useData("/budgets", "agents");
  return (
    <Page title="Agent budgets" description="Limit each token or OAuth connection. Daily operations and upload reservations reset at midnight UTC; storage includes retained versions until they are permanently removed." error={data.error}>
      <Button variant="outline" disabled={data.loading} onClick={() => void data.refresh()}>Refresh usage</Button>
      {data.items.length ? (
        <div className="space-y-5">{data.items.map((a) => <AgentBudget key={a.id} agent={a} refresh={data.refresh} />)}</div>
      ) : <Empty loading={data.loading} text="Create a token or connect an MCP client to start managing its budget." />}
    </Page>
  );
}

function AgentBudget({ agent: a, refresh }: { agent: any; refresh: () => Promise<void> }) {
  const action = useAction(), [paused, setPaused] = useState(!!a.paused);
  const [limits, setLimits] = useState({ storage: a.storage_limit ?? "", uploads: a.upload_limit ?? "", ops: a.operation_limit ?? "" });
  const warning = [[a.storage_bytes, a.storage_limit], [a.upload_bytes, a.upload_limit], [a.operations, a.operation_limit]].some(([u, l]) => l !== null && u >= l * 0.8);
  const toLimit = (v: string | number) => (v === "" ? null : Number(v));
  const fields = [["storage", "Storage limit (bytes)"], ["uploads", "Daily uploads (bytes)"], ["ops", "Daily operations"]] as const;

  return (
    <Disclosure>
      <DisclosureSummary>
        <span>
          <span className="block font-semibold">{a.label}</span>
          <span className="mt-1 block text-xs text-muted-foreground">{formatBytes(a.storage_bytes)} stored · {a.operations} operations today{a.paused ? " · Paused" : ""}{warning ? " · Near budget limit" : ""}</span>
        </span>
      </DisclosureSummary>
      <form className="space-y-4" onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await platform("/budgets/" + a.id, "PUT", { paused, storageLimit: toLimit(limits.storage), uploadLimit: toLimit(limits.uploads), operationLimit: toLimit(limits.ops) });
          await refresh(); action.setNotice("Budget saved.");
        });
      }}>
        <div><h2 className="font-semibold">{a.label}</h2><p className="section-copy">{a.path_prefix} · {formatBytes(a.storage_bytes)} stored · {formatBytes(a.upload_bytes)} uploaded today · {a.operations} operations today</p></div>
        {warning && <p role="status" className="text-warning">At least one budget has reached 80% of its limit.</p>}
        <div className="grid gap-3 md:grid-cols-3">
          {fields.map(([k, label]) => <Field key={k} label={label} type="number" min={0} value={limits[k]} placeholder="Unlimited" onChange={(e) => setLimits({ ...limits, [k]: e.target.value })} />)}
        </div>
        <label className="flex gap-2 text-sm"><input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />Pause this agent</label>
        {action.error && <p role="alert" className="text-destructive">{action.error}</p>}
        {action.notice && <p role="status">{action.notice}</p>}
        <Button variant="outline" disabled={action.busy}>Save budget</Button>
      </form>
    </Disclosure>
  );
}
