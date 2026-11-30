import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Select, SelectItem } from "~/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { Textarea } from "~/components/ui/textarea";
import type { FeatureResult } from "~/lib/browser-feature-core";
import { useBrowserRead } from "~/lib/browser-helpers";
import { decodeEditableText } from "~/lib/text-tools";
import { browserFeatures, type BrowserFeatureGroup, type BrowserFeatureId } from "~/lib/tool-catalogs";
import { AgentOutput, type OutputSaveState } from "./AgentOutput";
import { ResultPageControls, useResultPage } from "./ResultPage";
import { platform } from "./shared";

type Option = { key: string; label: string; value: string; choices?: [string, string][]; multiline?: boolean };
type Config = { hint: string; input?: string; secondary?: string; example: string; extra?: string; options: Option[] };
const opt = (key: string, label: string, value: string, choices?: [string, string][], multiline?: boolean): Option => ({ key, label, value, choices, multiline });
const cfg = (hint: string, example: string, options: Option[], rest?: Pick<Config, "input" | "secondary" | "extra">): Config => ({ hint, example, options, ...rest });

const pointer = opt("pointer", "Field pointer (empty selects the whole record)", "/id");
const keep = opt("keep", "Keep occurrence", "first", [["first", "First"], ["last", "Last"]]);
const direction = opt("direction", "Sort direction", "asc", [["asc", "Ascending"], ["desc", "Descending"]]);
const delimiter = opt("delimiter", "CSV delimiter", ",", [[",", "Comma"], [";", "Semicolon"], ["\t", "Tab"]]);
const column = opt("column", "Key column", "id"), columns = opt("columns", "Key columns, one per line", "team", undefined, true);
const jsonEx = '[{"id":"a","team":"north","amount":9007199254740993},{"id":"b","team":"south","amount":2},{"id":"a","team":"north","amount":3}]';
const csvEx = "id,team,amount\na,north,0.1\nb,south,0.2\nc,north,0.2\n";

export const preparationConfig: Record<BrowserFeatureId, Config> = {
  "record-project": cfg('Map output names to nested JSON Pointers, for example {"owner":"/user/name"}. Escape / as ~1 and ~ as ~0. Only mapped fields are exported.', jsonEx,
    [opt("missing", "Missing source fields", "error", [["error", "Stop with an error"], ["null", "Write null"], ["omit", "Omit the field"]])],
    { secondary: "Output name → pointer mapping (JSON object)", extra: '{"identifier":"/id","total":"/amount"}' }),
  "record-dedupe": cfg("Choose a key pointer, or leave it empty to compare whole records. Object key order is ignored; equivalent numeric values match exactly. Missing keys form their own group, distinct from null. Surviving numeric literals are preserved.", jsonEx, [pointer, keep]),
  "record-group": cfg("Group on a string, number, boolean, or null. Missing keys stop the preview. Equivalent numeric values share a group; each group retains its first key literal and source order.", jsonEx, [{ ...pointer, value: "/team" }]),
  "record-sort": cfg("Stable scalar sorting: null, boolean, number, then string in ascending order; descending reverses that order. Text uses case-sensitive code-unit order. Missing fields stop the preview; equal keys retain source order.", jsonEx, [{ ...pointer, value: "/amount" }, direction]),
  "record-index": cfg("Build an object whose keys come from a unique string field. Duplicate, missing, or non-string keys stop the preview. Choose a genuinely unique field before indexing.", '[{"id":"a","amount":9007199254740993},{"id":"b","amount":2}]', [pointer]),
  "record-patch": cfg("Preview up to 100 JSON Patch operations in order. Arrays use zero-based indices; add also accepts -. Test compares JSON values without numeric rounding. Removing the root is refused because no JSON output would remain; replace the root instead. Any failed operation refuses the whole preview.", '{"items":["draft","ready"],"version":1}', [],
    { input: "Source JSON document", secondary: "JSON Patch operations", extra: '[{"op":"test","path":"/version","value":1.0},{"op":"move","from":"/items/0","path":"/items/1"},{"op":"replace","path":"/version","value":2}]' }),
  "record-audit": cfg("Rules require pointer and type; required defaults to true. Types: string, number, boolean, null, array, object. This is a small record contract, not JSON Schema. Counts cover all records; at most 1,000 findings are reported.", '[{"id":"a","amount":1},{"id":2},{"id":"c","amount":null}]', [],
    { secondary: "Contract rules (JSON array)", extra: '[{"pointer":"/id","type":"string"},{"pointer":"/amount","type":"number","required":true}]' }),
  "table-sort": cfg("Select one column. Text order is case-sensitive; decimal order is exact, including large integers and exponents. Numeric sorting refuses blanks and invalid numbers. Equal keys keep their original order.", csvEx,
    [delimiter, { ...column, value: "amount" }, opt("type", "Sort values as", "number", [["number", "Exact decimal numbers"], ["text", "Text"]]), direction]),
  "table-dedupe": cfg("Select one or more exact header names. Key cells are compared as text, so empty strings and distinct decimal spellings remain distinct. Retained rows stay in source order.", csvEx, [delimiter, columns, keep]),
  "table-group": cfg("Group by exact header names; leave the group list empty for one summary. Counts are always included. An optional numeric column adds an exact decimal sum. Normalized exponents must be within ±1,000 and working sums within 2,048 digits.", csvEx,
    [delimiter, { ...columns, label: "Group columns, one per line (empty = all rows)" }, opt("sum", "Column to sum (optional)", "amount")]),
  "table-unpivot": cfg("Retain identity columns and convert selected measures into field/value rows. Unselected columns are omitted. Identity and measure lists must be disjoint. The resulting table is checked before expansion.", "id,jan,feb\na,10,20\nb,30,40\n",
    [delimiter, { ...columns, label: "Identity columns, one per line", value: "id" }, opt("measures", "Measure columns, one per line", "jan\nfeb", undefined, true)]),
  "table-append": cfg("Append the second table after the first, matching exact header names. Strict mode requires matching names in any order. Union mode includes all columns and fills absent cells with empty strings.", csvEx,
    [delimiter, opt("mode", "Schema policy", "strict", [["strict", "Require the same columns"], ["union", "Union of all columns"]])],
    { secondary: "CSV to append", extra: "amount,id,team\n0.3,d,south\n" }),
  "table-rename": cfg("Map existing names to their replacements. All renames are evaluated together, so swapping two headers works. Blank names, unknown source names, and destination collisions stop the preview.", csvEx, [delimiter],
    { secondary: "Header mapping (JSON object)", extra: '{"id":"record_id","amount":"total"}' }),
  "table-reconcile": cfg("Compare tables with matching header names and unique, nonempty key cells. The report includes changed columns, complete before/after row arrays, and parsed record numbers (header is row 1). Column order may differ.", csvEx, [delimiter, column],
    { secondary: "After CSV", extra: "id,team,amount\na,north,0.1\nb,south,0.5\nd,west,0.2\n" }),
  "document-links": cfg("Inventories simple inline [label](target) links and images. Fenced/indented code and matched inline backtick spans are skipped. Reference links, HTML, autolinks, titles, escaped labels, and nested parentheses are outside the supported subset. Targets remain inert; classifications do not prove safety or existence.",
    "# Handoff\n[Guide](./guide.md)\n[API](https://example.test/api)\n[Review](javascript:alert)\n![Diagram](./diagram.png)\n",
    [opt("filter", "Link view", "all", [["all", "All supported links"], ["review", "Targets needing review"]])], { input: "Markdown document" }),
  "document-tasks": cfg("Extracts - [ ], * [x], + [X], and numbered task items indented up to three spaces. Uses the nearest preceding ATX heading (# … ######). Fenced and indented code, deeply nested tasks, and setext headings are outside this subset.",
    "# Release\n- [ ] Review the manifest\n- [x] Prepare inputs\n## Follow-up\n1. [ ] Share the report\n",
    [opt("status", "Task status", "all", [["all", "All tasks"], ["open", "Open tasks"], ["complete", "Completed tasks"]])], { input: "Markdown document" }),
  "document-redact": cfg("Supply named literal strings, not patterns. At each position the longest matching literal wins; replacement text is never processed again. Matching is case-sensitive. This is not automatic secret detection. Rule names appear in output, so use nonsensitive labels.",
    "Contact person@example.test about reference ACCT-1042.\n", [],
    { input: "Text to redact", secondary: "Redaction rules (JSON array)", extra: '[{"name":"email","literal":"person@example.test"},{"name":"account","literal":"ACCT-1042"}]' }),
};

export function PreparationReview({ result }: { result: FeatureResult }) {
  const page = useResultPage(result.rows ?? []);
  if (!result.columns) return null;
  return (
    <section className="space-y-3" aria-label="Preview findings">
      <h3 className="font-semibold">Review findings</h3>
      {!page.total ? <p role="status" className="text-sm text-muted-foreground">No matching findings in this preview.</p> : (
        <>
          <Table aria-label="Preview findings" scrollClassName="max-h-96">
            <TableHeader><TableRow>{result.columns.map((name) => <TableHead key={name}>{name}</TableHead>)}</TableRow></TableHeader>
            <TableBody>
              {page.rows.map((row, i) => (
                <TableRow key={page.page * 100 + i}>
                  {row.map((cell, col) => <TableCell key={col} className="max-w-80 break-words whitespace-pre-wrap">{cell.length > 300 ? cell.slice(0, 300) + "…" : cell || "—"}</TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <ResultPageControls {...page} label="findings" />
          <p className="text-xs text-muted-foreground">Cells show up to 300 characters. The downloaded report includes full values.</p>
        </>
      )}
    </section>
  );
}

export const preparationContentType = (f: string) =>
  f.endsWith(".csv") ? "text/csv" : f.endsWith(".json") ? "application/json" : f.endsWith(".md") ? "text/markdown" : "text/plain";
const defaultsFor = (id: BrowserFeatureId) => Object.fromEntries(preparationConfig[id].options.map((o) => [o.key, o.value]));
const ErrorAlert = ({ message }: { message?: string }) =>
  message ? <Alert variant="destructive"><AlertDescription>{message}</AlertDescription></Alert> : null;

export function DataPreparationWorkbench({ group }: { group: BrowserFeatureGroup }) {
  const location = useLocation(), navigate = useNavigate(), available = browserFeatures.filter((f) => f.group === group);
  const linked = available.find((f) => f.id === location.hash.replace(/^#/, ""));
  const [id, setId] = useState<BrowserFeatureId>(linked?.id ?? available[0].id);
  const spec = preparationConfig[id], feature = browserFeatures.find((item) => item.id === id)!;
  const [saveState, setSaveState] = useState<OutputSaveState>({ busy: false }), saveRef = useRef(saveState);
  const saveChanged = (state: OutputSaveState) => { saveRef.current = state; setSaveState(state); };
  const [input, setInput] = useState(""), [secondary, setSecondary] = useState(""), [options, setOptions] = useState<Record<string, string>>(() => defaultsFor(id));
  const [result, setResult] = useState<FeatureResult | null>(null), [sourcePath, setSourcePath] = useState("");
  const [target, setTarget] = useState("input"), [errorLane, setErrorLane] = useState<"read" | "preview" | null>(null);
  const reader = useBrowserRead(), preview = useBrowserRead(), busy = reader.busy || preview.busy || saveState.busy;
  const change = (fn: () => void) => { if (!saveRef.current.busy) { reader.cancel(); preview.cancel(); fn(); setResult(null); setErrorLane(null); } };
  const select = (next: BrowserFeatureId, updateHash = true) => {
    if (saveRef.current.busy) return;
    change(() => { setId(next); setOptions(defaultsFor(next)); setSecondary(""); setTarget("input"); });
    if (updateHash) void navigate({ hash: next, resetScroll: false });
  };
  useEffect(() => {
    const next = linked?.id ?? (available.some((item) => item.id === id) ? id : available[0].id);
    if (!saveState.busy && next !== id) select(next, false);
  }, [linked?.id, group, saveState.busy]);
  const load = (text: string) => { (target === "secondary" ? setSecondary : setInput)(text); setResult(null); };
  const activeError = errorLane === "read" ? reader.error : errorLane === "preview" ? preview.error : "";
  return (
    <section className="agent-tool-form min-w-0" aria-label={group.replaceAll("-", " ")}>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <label className="grid content-start gap-2 text-sm font-medium">
          Choose a task
          <Select aria-label={group.replaceAll("-", " ") + " task"} value={id} disabled={busy} onValueChange={(v) => select(v as BrowserFeatureId)}>
            {available.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}
          </Select>
        </label>
        <div className="rounded-lg border bg-muted/30 p-4">
          <p className="section-label">Prepare → Preview → Export</p>
          <h3 className="mt-1 font-semibold">{feature.label}</h3>
          <p className="mt-2 text-sm text-muted-foreground">{feature.description}</p>
        </div>
      </div>
      <p className="section-copy">{spec.hint}</p>
      {group === "table-preparation" ? <p className="text-xs text-muted-foreground">CSV exports prefix formula-like cells, including negative numbers, with an apostrophe. Those protected cells remain text if reused as input; keep your original source for further numeric operations.</p> : null}
      <details className="rounded-lg border p-3">
        <summary className="cursor-pointer text-sm font-medium">Load a workspace or local file</summary>
        <div className="mt-4 space-y-3">
          {spec.secondary ? (
            <label className="grid gap-2 text-sm">
              Load into
              <Select aria-label="Load into" value={target} disabled={busy} onValueChange={setTarget}>
                <SelectItem value="input">Source input</SelectItem>
                <SelectItem value="secondary">{spec.secondary}</SelectItem>
              </Select>
            </label>
          ) : null}
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
            e.preventDefault();
            if (saveRef.current.busy) return;
            setResult(null); setErrorLane("read");
            void reader.run((s) => platform("/text?path=" + encodeURIComponent(sourcePath), "GET", undefined, s), (f) => load(f.text));
          }}>
            <label className="grid flex-1 gap-2 text-sm">Workspace file path<Input required maxLength={4096} value={sourcePath} disabled={busy} onChange={(e) => setSourcePath(e.target.value)} placeholder="/inputs/source.json" /></label>
            <Button variant="outline" disabled={busy}>Load file</Button>
          </form>
          <label className="grid gap-2 text-sm">
            Local UTF-8 file (up to 256 KiB)
            <Input type="file" disabled={busy} onChange={(e) => {
              const file = e.target.files?.[0]; e.target.value = "";
              if (!file || saveRef.current.busy) return;
              setResult(null); setErrorLane("read");
              void reader.run(async () => { if (file.size > 262144) throw new Error("Local file exceeds 256 KiB. Choose a smaller file."); return decodeEditableText(await file.arrayBuffer()); }, load);
            }} />
          </label>
        </div>
      </details>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">Inputs stay in this tab. Only explicit workspace loads and saves use the network.</p>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => change(() => { setInput(spec.example); setSecondary(spec.extra ?? ""); setOptions(defaultsFor(id)); })}>Replace inputs with example</Button>
      </div>
      <label className="grid gap-2 text-sm font-medium">
        {spec.input ?? (group === "record-preparation" ? "JSON array" : "Source CSV")}
        <Textarea rows={7} maxLength={262144} value={input} disabled={busy} onChange={(e) => change(() => setInput(e.target.value))} spellCheck={false} />
      </label>
      {spec.secondary ? (
        <label className="grid gap-2 text-sm font-medium">{spec.secondary}<Textarea rows={5} maxLength={262144} disabled={busy} value={secondary} onChange={(e) => change(() => setSecondary(e.target.value))} spellCheck={false} /></label>
      ) : null}
      <fieldset className="grid min-w-0 gap-4 sm:grid-cols-2" disabled={busy}>
        <legend className="sr-only">Preparation options</legend>
        {spec.options.map((o) => {
          const update = (v: string) => change(() => setOptions({ ...options, [o.key]: v }));
          return (
            <label key={o.key} className="grid content-start gap-2 text-sm font-medium">
              {o.label}
              {o.choices ? (
                <Select aria-label={o.label} value={options[o.key]} disabled={busy} onValueChange={update}>
                  {o.choices.map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}
                </Select>
              ) : o.multiline ? <Textarea rows={3} maxLength={4096} value={options[o.key]} onChange={(e) => update(e.target.value)} />
                : <Input maxLength={4096} value={options[o.key]} onChange={(e) => update(e.target.value)} />}
            </label>
          );
        })}
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy} aria-label={"Preview " + feature.label.toLowerCase()} onClick={() => {
          if (saveRef.current.busy) return;
          setResult(null); setErrorLane("preview");
          void preview.run(async (signal) => {
            const run = group === "record-preparation" ? (await import("~/lib/browser-record-tools")).runRecordTool
              : group === "table-preparation" ? (await import("~/lib/browser-table-tools")).runTableTool
              : (await import("~/lib/browser-document-tools")).runDocumentTool;
            if (signal.aborted) throw new Error("Preview cancelled.");
            return run(id, input, secondary, options);
          }, setResult);
        }}>{preview.busy ? "Preparing preview…" : "Generate preview"}</Button>
        {reader.busy || preview.busy ? <Button variant="outline" onClick={() => { reader.cancel(); preview.cancel(); }}>Cancel {reader.busy ? "loading" : "preview"}</Button> : null}
        <p role="status" className="text-xs text-muted-foreground">
          {saveState.busy ? "Creating file… Inputs stay locked until the save finishes." : reader.busy ? "Loading source…" : "256 KiB per input/output · JSON: 10,000 values / 40 levels · CSV: 5,000 rows / 200 columns"}
        </p>
      </div>
      <ErrorAlert message={activeError} />
      {result ? (
        <div className="space-y-5">
          <PreparationReview result={result} />
          <AgentOutput key={result.output} result={result} contentType={preparationContentType(result.filename)} onSaveStateChange={saveChanged} />
          {group !== "document-preparation" && id !== "record-audit" && id !== "table-reconcile" ? (
            <Button variant="outline" disabled={busy} onClick={() => change(() => setInput(result.output))}>Use output as source</Button>
          ) : null}
        </div>
      ) : <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Choose a task, paste or load inputs, then preview. Results appear here for review before export.</p>}
      {!result && saveState.notice ? <p role="status">{saveState.notice}</p> : null}
      {!result ? <ErrorAlert message={saveState.error} /> : null}
    </section>
  );
}

export const RecordPreparation = () => <DataPreparationWorkbench group="record-preparation" />;
export const TablePreparation = () => <DataPreparationWorkbench group="table-preparation" />;
export const DocumentPreparation = () => <DataPreparationWorkbench group="document-preparation" />;
