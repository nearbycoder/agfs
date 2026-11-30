import { useLocation } from "@tanstack/react-router";
import {
  Binary, BookOpen, Braces, FileJson, FilePenLine, GitCompare, GitCompareArrows,
  LayoutTemplate, LocateFixed, Logs, ShieldCheck, StickyNote, Table2, TableProperties, type LucideIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Input } from "~/components/ui/input";
import { browserFeatures, featureGroup } from "~/lib/tool-catalogs";
import { LoadingState } from "./shared";

const loadPrep = () => import("./DataPreparationWorkbench"), loadCsv = () => import("./CsvTools");
const loadJson = () => import("./JsonTools"), loadText = () => import("./TextTools"), loadEditor = () => import("./TextEditor");
const lazyTool = <T extends Record<string, unknown>>(load: () => Promise<T>, key: keyof T) =>
  lazy(() => load().then((m) => ({ default: m[key] as ComponentType })));

type ToolEntry = [string, string, string, string, LucideIcon, ComponentType, () => Promise<unknown>];
const tools: ToolEntry[] = [
  ["record-preparation", "Prepare", "Prepare JSON records", "Shape, organize, patch, and audit records before a handoff. Seven connected tasks, exact numbers, local previews.", Braces, lazyTool(loadPrep, "RecordPreparation"), loadPrep],
  ["table-preparation", "Prepare", "Prepare & reconcile tables", "Sort, deduplicate, summarize, reshape, append, rename, and compare CSV datasets in one workflow.", TableProperties, lazyTool(loadPrep, "TablePreparation"), loadPrep],
  ["document-preparation", "Prepare", "Review documents for handoff", "Inventory Markdown links, extract tasks, and redact configured literals before sharing a document.", BookOpen, lazyTool(loadPrep, "DocumentPreparation"), loadPrep],
  ["encoding-workbench", "Convert", "Encoding workbench", "Convert UTF-8, Base64, and hex with strict validation.", Binary, lazyTool(loadText, "EncodingWorkbench"), loadText],
  ["file-integrity", "Verify", "SHA-256 verification", "Check local file integrity without uploading.", ShieldCheck, lazyTool(loadText, "FileIntegrity"), loadText],
  ["json-compare", "Compare", "JSON structural comparison", "Review added, removed, and changed values.", GitCompareArrows, lazyTool(loadJson, "JsonCompare"), loadJson],
  ["json-pointer", "Inspect", "JSON Pointer extraction", "Extract exactly the value you need.", LocateFixed, lazyTool(loadJson, "JsonPointer"), loadJson],
  ["jsonl-explorer", "Inspect", "JSONL log explorer", "Find signals in line-delimited event logs.", Logs, lazyTool(loadJson, "JsonlExplorer"), loadJson],
  ["json-to-csv", "Convert", "JSON to CSV", "Turn object arrays into spreadsheet-ready tables.", TableProperties, lazyTool(loadJson, "JsonToCsv"), loadJson],
  ["csv-to-json", "Convert", "CSV to JSON", "Turn rows into portable JSON records.", FileJson, lazyTool(loadCsv, "CsvToJson"), loadCsv],
  ["markdown-reader", "Write", "Markdown reading room", "Read documents with an outline and quiet typography.", BookOpen, lazyTool(loadText, "MarkdownReader"), loadText],
  ["text-editor", "Write", "Text editor", "Write, edit, and save files safely.", FilePenLine, lazyTool(loadEditor, "TextEditor"), loadEditor],
  ["file-notes", "Write", "File notes", "Leave context for your next review.", StickyNote, lazyTool(loadText, "FileNotes"), loadText],
  ["file-templates", "Write", "File templates", "Start with a reusable structure.", LayoutTemplate, lazyTool(loadText, "FileTemplates"), loadText],
  ["csv-inspector", "Inspect", "CSV inspector", "Explore rows, columns, and values.", Table2, lazyTool(loadCsv, "CsvInspector"), loadCsv],
  ["json-inspector", "Inspect", "JSON inspector", "Validate, format, and explore JSON.", Braces, lazyTool(loadJson, "JsonInspector"), loadJson],
  ["text-comparison", "Compare", "Text comparison", "See exactly what changed between files.", GitCompare, lazyTool(loadText, "TextCompare"), loadText],
];

const toolGroups = Object.fromEntries(tools.map(([id, group]) => [id, group]));
const categories = ["Write", "Prepare", "Inspect", "Convert", "Compare", "Verify", "All"];

export function FileToolsPage() {
  const location = useLocation(), [category, setCategory] = useState("Write"), [query, setQuery] = useState("");
  useEffect(() => {
    if (!location.hash) return;
    const hash = location.hash.replace(/^#/, ""), id = featureGroup(hash) ?? hash;
    setCategory(toolGroups[id] ?? "All"); setQuery("");
    const target = document.getElementById(id);
    if (target instanceof HTMLDetailsElement) { target.open = true; requestAnimationFrame(() => target.scrollIntoView({ block: "start" })); }
  }, [location.hash]);
  const q = query.trim().toLowerCase();
  const matches = ([id, group, label, description]: ToolEntry) =>
    (category === "All" || group === category) &&
    `${label} ${description} ${browserFeatures.filter((f) => f.group === id).map((f) => f.label + " " + f.description).join(" ")}`.toLowerCase().includes(q);
  const count = tools.filter(matches).length;
  return (
    <section className="workspace-page">
      <header className="workspace-page-heading">
        <h1 className="dashboard-title">File tools</h1>
        <p className="section-copy">A workbench for inspecting, editing, and understanding your files.</p>
      </header>
      <div className="tool-finder">
        <label className="grid gap-2 text-sm font-medium">
          Find a tool
          <Input type="search" value={query} placeholder="Try JSON, compare, or Markdown…" onChange={(e) => { setQuery(e.target.value); if (e.target.value) setCategory("All"); }} />
        </label>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Tool categories">
          {categories.map((name) => (
            <Button key={name} variant={category === name ? "secondary" : "ghost"} size="sm" aria-pressed={category === name} onClick={() => setCategory(name)}>{name}</Button>
          ))}
        </div>
        <p role="status" className="text-xs text-muted-foreground">{count} {count === 1 ? "tool" : "tools"} · Open one to get started.</p>
      </div>
      {!count ? (
        <div className="empty-state rounded-xl border border-dashed p-8 text-center">
          <p className="section-copy">No tools match your search.</p>
          <Button className="mt-3" variant="outline" onClick={() => { setQuery(""); setCategory("All"); }}>Show all tools</Button>
        </div>
      ) : null}
      <div className="space-y-4">
        {tools.map((entry) => {
          const [id, , label, description, Icon, Component, preload] = entry, warm = () => { void preload().catch(() => {}); };
          return (
            <Disclosure key={id} id={id} hidden={!matches(entry)} lazy onPointerEnter={warm} onFocus={warm} className="tool-workbench">
              <DisclosureSummary>
                <span className="rounded-lg bg-accent p-2.5 text-accent-foreground"><Icon className="size-4" /></span>
                <span><span className="block font-semibold">{label}</span><span className="mt-1 block text-xs font-normal text-muted-foreground">{description}</span></span>
              </DisclosureSummary>
              <Suspense fallback={<LoadingState label={"Opening " + label.toLowerCase()} />}><Component /></Suspense>
            </Disclosure>
          );
        })}
      </div>
    </section>
  );
}
