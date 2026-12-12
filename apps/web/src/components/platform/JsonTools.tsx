import { useDeferredValue, useMemo, useState } from "react";
import { Button } from "~/components/ui/button";
import { TableCell, TableHead, TableRow } from "~/components/ui/table";
import { downloadText } from "~/lib/browser-helpers";
import {
  compareJson, filterJsonl, inspectJson, jsonKind, jsonlRecords, jsonToCsv,
  parseExactJson, resolvePointer, stringifyExactJson, utf8Bytes, visibleJsonNodes, type JsonValue,
} from "~/lib/json-tools";
import { Field, platform, useAction } from "./shared";
import { ActionStatus, copyText, DataTable, DELIMITERS, Pager, PreviewExport, SelectField, slicePage, TextToolSource, ToolSection } from "./TextTools";

const jsonViews = [["tree", "Tree"], ["formatted", "Formatted"], ["raw", "Raw source"]] as const;
export function JsonInspector() {
  const [path, setPath] = useState(""), [view, setView] = useState("tree"), [query, setQuery] = useState("");
  const [page, setPage] = useState(0), [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [loaded, setLoaded] = useState<{ path: string; raw: string; inspection: ReturnType<typeof inspectJson> } | null>(null);
  const action = useAction(), deferredQuery = useDeferredValue(query), deferredCollapsed = useDeferredValue(collapsed);
  const nodes = useMemo(() => (view === "tree" ? visibleJsonNodes(loaded?.inspection.nodes ?? [], deferredCollapsed, deferredQuery) : []), [loaded, deferredCollapsed, deferredQuery, view]);
  const { pages, current, slice } = slicePage(nodes, page, 100);
  return (
    <ToolSection label="JSON inspector" hint="Validate JSON up to 256 KiB, 40 levels and 10,000 values. Inspect escaped JSON Pointer paths, search values, or copy the formatted document. Tree values use JavaScript number precision. Formatted and raw views preserve exact number literals and duplicate keys.">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          setLoaded(null);
          const file = await platform("/text?path=" + encodeURIComponent(path));
          setLoaded({ path: file.path, raw: file.text, inspection: inspectJson(file.text) });
          setPage(0); setCollapsed(new Set()); setQuery("");
        });
      }}>
        <Field label="JSON file path" required value={path} disabled={action.busy} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy}>Inspect JSON</Button>
      </form>
      <ActionStatus error={action.error} notice={action.notice} />
      {loaded ? (
        <>
          <h3 className="font-mono break-all">{loaded.path}</h3>
          <div className="flex flex-wrap items-end gap-3">
            <SelectField label="JSON view" value={view} onChange={setView} options={jsonViews} />
            <Button variant="outline" onClick={() => copyText(action, loaded.inspection.formatted, "Formatted JSON copied.")}>Copy formatted JSON</Button>
          </div>
          {view === "tree" ? (
            <>
              <Field label="Search JSON paths and values" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
              <p className="text-sm" role="status">Valid JSON · {loaded.inspection.nodes.length} values · {nodes.length} visible matches{query !== deferredQuery ? " · Filtering…" : ""}</p>
              <ul className="max-h-96 overflow-auto rounded-lg border p-3 font-mono text-xs">
                {slice.map((n) => (
                  <li key={n.path} style={{ paddingLeft: Math.min(n.depth, 8) * 12 }} className="py-1 break-all">
                    {n.container ? (
                      <button className="mr-2 underline" aria-expanded={!collapsed.has(n.path)} aria-label={"Toggle " + (n.path || "root")} onClick={() => {
                        const next = new Set(collapsed); next.has(n.path) ? next.delete(n.path) : next.add(n.path); setCollapsed(next);
                      }}>{collapsed.has(n.path) ? "+" : "−"}</button>
                    ) : null}
                    <span title={n.path || "/"}>{n.path || "(root)"}</span>: <strong>{n.value}</strong>
                  </li>
                ))}
              </ul>
              <Pager page={current} pages={pages} onPage={setPage} label="JSON values" showCount />
            </>
          ) : <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-lg border p-3 text-xs">{view === "raw" ? loaded.raw : loaded.inspection.formatted}</pre>}
        </>
      ) : null}
    </ToolSection>
  );
}

const changeKinds = ["all", "added", "removed", "changed"];
export function JsonCompare() {
  const [left, setLeft] = useState<{ path: string; value: JsonValue } | null>(null), [right, setRight] = useState<{ path: string; value: JsonValue } | null>(null);
  const [filter, setFilter] = useState("all"), [page, setPage] = useState(0);
  const result = useMemo(() => {
    if (!left || !right) return null;
    try { return { changes: compareJson(left.value, right.value), error: "" }; }
    catch (e) { return { changes: [], error: e instanceof Error ? e.message : "Cannot compare" }; }
  }, [left, right]);
  const filtered = useMemo(() => result?.changes.filter((c) => filter === "all" || c.kind === filter) ?? [], [result, filter]);
  const { pages, current, slice } = slicePage(filtered, page, 50);
  return (
    <ToolSection label="JSON structural comparison" hint="Compare two JSON documents by structure. Object key order is ignored; arrays compare by index. Number spelling is exact, so 1 and 1.0 are reported as different. Up to 2,000 changes and 1 MiB of comparison data.">
      <div className="grid gap-4 lg:grid-cols-2">
        {([["Before", left, setLeft], ["After", right, setRight]] as const).map(([side, doc, setter]) => (
          <div key={side} className="space-y-2">
            <TextToolSource label={side + " JSON"} onLoad={(file) => { setter({ path: file.path, value: parseExactJson(file.text) }); setPage(0); }} />
            {doc ? <p className="break-all font-mono text-xs">{side}: {doc.path}</p> : null}
          </div>
        ))}
      </div>
      {result?.error ? <p role="alert">{result.error}</p> : result ? (
        <>
          <SelectField label="Change type" value={filter} options={changeKinds} onChange={(v) => { setFilter(v); setPage(0); }} />
          <p role="status">{result.changes.length} total changes · {filtered.length} shown · Page {current + 1} of {pages}</p>
          {!result.changes.length ? <p>Documents have the same structure and values.</p> : (
            <DataTable label="JSON changes" scroll="max-h-96" headers={["Pointer", "Change", "Before", "After"]}>
              {slice.map((c) => (
                <TableRow key={c.path}>
                  <TableHead scope="row" className="max-w-48 break-all">{c.path || "(root)"}</TableHead>
                  <TableCell>{c.kind}</TableCell>
                  <TableCell className="max-w-72 break-all whitespace-pre-wrap font-mono text-xs">{c.before?.slice(0, 2000) ?? "—"}</TableCell>
                  <TableCell className="max-w-72 break-all whitespace-pre-wrap font-mono text-xs">{c.after?.slice(0, 2000) ?? "—"}</TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
          <Pager page={current} pages={pages} onPage={setPage} label="JSON changes" extra={
            <Button onClick={() => downloadText("json-comparison.json", JSON.stringify({ before: left?.path, after: right?.path, numberComparison: "exact token spelling", changes: result.changes }, null, 2), "application/json")}>Download full comparison</Button>
          } />
          <p className="text-xs text-muted-foreground">Cell previews show 2,000 characters. The report contains all changes, independent of the filter, with complete values stored as JSON source strings.</p>
        </>
      ) : null}
    </ToolSection>
  );
}

export function JsonToCsv() {
  const [delimiter, setDelimiter] = useState(","), [loaded, setLoaded] = useState<({ path: string } & ReturnType<typeof jsonToCsv>) | null>(null);
  return (
    <ToolSection label="JSON to CSV" hint="Convert an array of objects into a table with every distinct field. Exact number tokens and nested JSON are preserved; missing fields become empty cells and null becomes “null”. Spreadsheet formulas receive a protective apostrophe. Up to 5,000 records, 200 columns, and 1 MiB output.">
      <SelectField label="JSON export delimiter" value={delimiter} options={DELIMITERS} onChange={(v) => { setDelimiter(v); setLoaded(null); }} />
      <TextToolSource label="JSON conversion" onLoad={(file) => setLoaded({ path: file.path, ...jsonToCsv(parseExactJson(file.text), delimiter) })} />
      {loaded ? (
        <>
          <h3 className="font-mono break-all">{loaded.path}</h3>
          <p role="status">{loaded.rows} records · {loaded.headers.length} columns</p>
          <PreviewExport text={loaded.text} filename="converted-table.csv" mime="text/csv;charset=utf-8" downloadLabel="Download converted CSV" note="First 12,000 characters shown. Download includes all records in the delimiter selected at load time. The source is unchanged." />
        </>
      ) : null}
    </ToolSection>
  );
}

export function JsonPointer() {
  const [loaded, setLoaded] = useState<{ path: string; value: JsonValue } | null>(null), [pointer, setPointer] = useState(""), action = useAction();
  const result = useMemo(() => {
    if (!loaded) return null;
    try {
      const r = resolvePointer(loaded.value, pointer);
      return r.found ? { text: stringifyExactJson(r.value), kind: jsonKind(r.value), error: "" } : { text: null, kind: "", error: "No value exists at this pointer." };
    } catch (e) { return { text: null, kind: "", error: e instanceof Error ? e.message : "Invalid pointer" }; }
  }, [loaded, pointer]);
  return (
    <ToolSection label="JSON Pointer extraction" hint="Extract a value with JSON Pointer. Empty selects the root; /items/0 selects an array item. Escape / as ~1 and ~ as ~0. Missing paths are distinct from null, and exact numeric tokens are preserved.">
      <TextToolSource label="JSON Pointer" onLoad={(file) => { setLoaded({ path: file.path, value: parseExactJson(file.text) }); setPointer(""); }} />
      <Field label="JSON Pointer expression" value={pointer} maxLength={4096} onChange={(e) => setPointer(e.target.value)} />
      {loaded ? <h3 className="font-mono break-all">{loaded.path}</h3> : null}
      {result?.error ? <p role="alert">{result.error}</p> : null}
      {result?.text !== null && result?.text !== undefined ? (
        <>
          <p role="status">Found {result.kind} · {utf8Bytes(result.text)} bytes</p>
          <PreviewExport
            text={result.text} filename="extracted-value.json" mime="application/json" downloadLabel="Download extracted JSON"
            note="Preview shows the first 12,000 characters. Copy and download contain the complete value." copyLabel="Copy extracted JSON" copyNotice="Extracted JSON copied." action={action}
          />
        </>
      ) : null}
      <ActionStatus error={action.error} notice={action.notice} />
    </ToolSection>
  );
}

export function JsonlExplorer() {
  const [loaded, setLoaded] = useState<{ path: string; records: ReturnType<typeof jsonlRecords> } | null>(null);
  const [query, setQuery] = useState(""), [level, setLevel] = useState("all"), [page, setPage] = useState(0), deferred = useDeferredValue(query);
  const filtered = useMemo(() => filterJsonl(loaded?.records ?? [], deferred, level === "all" ? null : level.slice(6)), [loaded, deferred, level]);
  const levels = useMemo(() => [...new Set(loaded?.records.map((r) => r.level))].sort(), [loaded]);
  const malformed = useMemo(() => loaded?.records.filter((r) => r.error).length ?? 0, [loaded]);
  const { pages, current, slice } = slicePage(filtered, page, 50);
  return (
    <ToolSection label="JSONL log explorer" hint="Explore up to 5,000 lines of JSONL. Blank lines are skipped; malformed lines remain visible with errors. Level uses a record’s string level or severity field. Downloads preserve each original line.">
      <TextToolSource label="JSONL" onLoad={(file) => { setLoaded({ path: file.path, records: jsonlRecords(file.text, false) }); setQuery(""); setLevel("all"); setPage(0); }} />
      {loaded ? (
        <>
          <h3 className="font-mono break-all">{loaded.path}</h3>
          <div className="flex flex-wrap gap-3">
            <Field label="Search log lines" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
            <SelectField label="Log level" value={level} onChange={(v) => { setLevel(v); setPage(0); }} options={[["all", "All levels"], ...levels.map((l) => ["level:" + l, l || "(empty)"] as const)]} />
          </div>
          <p role="status">{filtered.length} matches · {malformed} malformed lines · Page {current + 1} of {pages}{query !== deferred ? " · Filtering…" : ""}</p>
          <DataTable label="JSONL records" scroll="max-h-96" headers={["Line", "Level", "Record"]}>
            {slice.map((r) => (
              <TableRow key={r.line}>
                <TableHead scope="row">{r.line}</TableHead><TableCell>{r.level}</TableCell>
                <TableCell className="max-w-xl whitespace-pre-wrap break-all font-mono text-xs">{r.raw}{r.error ? <p className="mt-2 text-destructive">{r.error}</p> : null}</TableCell>
              </TableRow>
            ))}
          </DataTable>
          {!filtered.length ? <p>No matching log records.</p> : null}
          <Pager page={current} pages={pages} onPage={setPage} label="log records" extra={
            <Button disabled={!filtered.length || query !== deferred} onClick={() => downloadText("filtered-records.jsonl", filtered.map((r) => r.raw).join("\n") + "\n", "application/x-ndjson")}>Download matching JSONL</Button>
          } />
          <p className="text-xs text-muted-foreground">Filtered downloads include malformed lines when they match. Source files are unchanged.</p>
        </>
      ) : null}
    </ToolSection>
  );
}
