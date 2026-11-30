import { Link, useLocation } from "@tanstack/react-router";
import { ArrowUpRight, Bot, Database, Scan, ShieldCheck, Sparkles } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Input } from "~/components/ui/input";
import { Select, SelectItem } from "~/components/ui/select";
import { agentTools } from "~/lib/tool-catalogs";
import { LoadingState } from "./shared";

const WorkflowTool = lazy(() => import("./AgentWorkflowTool").then((m) => ({ default: m.AgentWorkflowTool })));
const ContextBuilder = lazy(() => import("./ContextPackBuilder").then((m) => ({ default: m.ContextPackBuilder })));
const icons = { Prepare: Sparkles, Data: Database, Inspect: Scan, Verify: ShieldCheck };
const stages = [["01", "Prepare context"], ["02", "Shape inputs"], ["03", "Inspect outputs"], ["04", "Verify delivery"]];

export function AgentToolsPage() {
  const location = useLocation(), [query, setQuery] = useState(""), [group, setGroup] = useState("All");
  useEffect(() => {
    if (!location.hash) return;
    setQuery(""); setGroup("All");
    const target = document.getElementById(location.hash.replace(/^#/, ""));
    if (target instanceof HTMLDetailsElement) { target.open = true; requestAnimationFrame(() => target.scrollIntoView({ block: "start" })); }
  }, [location.hash]);
  const q = query.trim().toLowerCase();
  const matches = (t: (typeof agentTools)[number]) => (group === "All" || t.group === group) && `${t.label} ${t.description}`.toLowerCase().includes(q);
  const count = agentTools.filter(matches).length;
  return (
    <section className="workspace-page agent-workbench">
      <header className="agent-page-heading">
        <div>
          <p className="section-label">Automation / Prepare & review</p>
          <h1 className="dashboard-title">Agent workbench</h1>
          <p className="section-copy">Give your agents better inputs. Inspect their outputs. Keep every step reviewable.</p>
        </div>
        <Button asChild variant="outline"><Link to="/app/runs"><Bot data-icon="inline-start" />Agent runs<ArrowUpRight data-icon="inline-end" /></Link></Button>
      </header>
      <div className="agent-workflow-strip" role="group" aria-label="Workflow stages">{stages.map(([n, l]) => <span key={n}><b>{n}</b> {l}</span>)}</div>
      <div className="agent-tool-finder">
        <label className="grid gap-2 text-sm font-medium">Find an agent tool<Input type="search" value={query} placeholder="Context, records, redaction, signatures…" onChange={(e) => setQuery(e.target.value)} /></label>
        <label className="grid gap-2 text-sm font-medium">
          Workflow stage
          <Select aria-label="Agent tool stage" value={group} onValueChange={setGroup}>
            {["All", "Prepare", "Data", "Inspect", "Verify"].map((g) => <SelectItem key={g} value={g}>{g}</SelectItem>)}
          </Select>
        </label>
        <p role="status" className="text-xs text-muted-foreground">{count} tools · Transformations run in your browser · Workspace permissions apply to file reads and saves</p>
      </div>
      <div className="agent-tool-list">
        {agentTools.map((tool) => {
          const Icon = icons[tool.group];
          return (
            <Disclosure key={tool.id} id={tool.id} hidden={!matches(tool)} lazy className="tool-workbench">
              <DisclosureSummary>
                <span className="tool-icon"><Icon className="size-4" /></span>
                <span className="min-w-0 flex-1"><span className="block font-semibold">{tool.label}</span><span className="mt-1 block text-xs font-normal text-muted-foreground">{tool.description}</span></span>
                <Badge variant="outline">{tool.group}</Badge>
              </DisclosureSummary>
              <Suspense fallback={<LoadingState label={"Opening " + tool.label} />}>
                {tool.id === "context-pack" ? <ContextBuilder /> : <WorkflowTool id={tool.id} />}
              </Suspense>
            </Disclosure>
          );
        })}
      </div>
      {!count ? (
        <div className="empty-state">
          <p>No tools match these filters.</p>
          <Button variant="outline" onClick={() => { setGroup("All"); setQuery(""); }}>Show all agent tools</Button>
        </div>
      ) : null}
    </section>
  );
}
