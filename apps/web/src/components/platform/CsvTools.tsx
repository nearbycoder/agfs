import { useDeferredValue, useMemo, useState } from "react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { TableCell, TableHead, TableRow } from "~/components/ui/table";
import { downloadText, useBrowserRead } from "~/lib/browser-helpers";
import { csvToJson, exportCsv, filterCsvRows, parseCsv, prepareCsvSearch, profileColumn } from "~/lib/csv-tools";
import { Field, platform, useAction } from "./shared";
import { ActionStatus, CheckField, DataTable, DELIMITERS, Pager, PreviewExport, SelectField, slicePage, TextToolSource, ToolSection } from "./TextTools";

export function CsvProfile({ rows, headers }: { rows: string[][]; headers: string[] }) {
  const [column, setColumn] = useState(0), [open, setOpen] = useState(false), index = Math.min(column, headers.length - 1);
  const profile = useMemo(() => (!open || index < 0 ? null : profileColumn(rows, index, headers.length)), [open, rows, index, headers.length]);
  return (
    <Disclosure open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <DisclosureSummary>Column quality & statistics</DisclosureSummary>
      {open && profile ? (
        <>
          <SelectField label="Profile column" value={index} onChange={(v) => setColumn(Number(v))} options={headers.map((h, i) => [i, h] as const)} />
          <p className="text-xs text-muted-foreground">
            Profiles all loaded data rows, independent of the table filter. Distinct and common values exclude blank and missing cells. Numbers use approximate JavaScript precision.
          </p>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[["Rows", profile.total], ["Missing cells", profile.missing], ["Blank cells", profile.blank], ["Distinct values", profile.distinct], ["Numeric cells", profile.numeric], ["Minimum", profile.min ?? "—"], ["Maximum", profile.max ?? "—"], ["Mean", profile.mean ?? "—"]].map(([label, value]) => (
              <div key={label} className="rounded-lg border p-3">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 break-all font-mono text-sm">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-sm">{profile.irregular} rows differ from the {headers.length}-column table width.</p>
          <DataTable label="Most common column values" headers={["Value", "Occurrences"]}>
            {profile.common.map(([value, count]) => (
              <TableRow key={value}><TableCell className="max-w-80 break-all whitespace-pre-wrap">{value}</TableCell><TableCell>{count}</TableCell></TableRow>
            ))}
          </DataTable>
          {!profile.common.length ? <p>No nonblank values to profile.</p> : null}
        </>
      ) : open ? <p>No columns available.</p> : null}
    </Disclosure>
  );
}

const exportScopes = [["all", "All matching rows"], ["page", "Current page"]] as const;
export function CsvDownload({ rows, page, headers, hasHeader }: { rows: string[][]; page: number; headers: string[]; hasHeader: boolean }) {
  const [scope, setScope] = useState("all"), [delimiter, setDelimiter] = useState(","), [includeHeader, setIncludeHeader] = useState(true);
  const action = useAction(), chosen = scope === "all" ? rows : rows.slice(page * 50, page * 50 + 50);
  return (
    <Disclosure>
      <DisclosureSummary>Export filtered CSV</DisclosureSummary>
      <div className="flex flex-wrap gap-3">
        <SelectField label="CSV export scope" value={scope} onChange={setScope} options={exportScopes} />
        <SelectField label="Export delimiter" value={delimiter} onChange={setDelimiter} options={DELIMITERS} />
      </div>
      <CheckField label={`Include ${hasHeader ? "source" : "generated"} column headers`} checked={includeHeader} onChange={setIncludeHeader} />
      <p className="text-sm">{chosen.length} data rows. Cells beginning with spreadsheet formula characters receive a protective apostrophe. The source stays unchanged.</p>
      <Button disabled={action.busy || !headers.length} onClick={() => void action.run(async () => {
        downloadText("filtered-data.csv", exportCsv(includeHeader ? [headers, ...chosen] : chosen, delimiter), "text/csv;charset=utf-8");
        action.setNotice("CSV download prepared.");
      })}>Download filtered CSV</Button>
      <ActionStatus error={action.error} notice={action.notice} />
    </Disclosure>
  );
}

export function CsvInspector() {
  const [path, setPath] = useState(""), [delimiter, setDelimiter] = useState(","), [loaded, setLoaded] = useState<{ path: string; rows: string[][] } | null>(null);
  const [query, setQuery] = useState(""), [column, setColumn] = useState(-1), [page, setPage] = useState(0), [header, setHeader] = useState(true);
  const action = useBrowserRead(), deferredQuery = useDeferredValue(query);
  const { width, headers, dataRows, irregular } = useMemo(() => {
    const source = loaded?.rows ?? [], width = source.reduce((n, row) => Math.max(n, row.length), 0);
    const headers = Array.from({ length: width }, (_, i) => (header ? source[0]?.[i] || `Column ${i + 1}` : `Column ${i + 1}`));
    return { width, headers, dataRows: source.slice(header ? 1 : 0), irregular: source.some((row) => row.length !== width) };
  }, [loaded?.rows, header]);
  const searchRows = useMemo(() => prepareCsvSearch(dataRows, header ? 2 : 1), [dataRows, header]);
  const filtered = useMemo(() => filterCsvRows(searchRows, deferredQuery, column), [searchRows, deferredQuery, column]);
  const exportRows = useMemo(() => filtered.map((row) => row.cells), [filtered]);
  const columnOptions = useMemo(() => [[-1, "All columns"] as const, ...headers.map((h, i) => [i, h] as const)], [headers]);
  const tableHeaders = useMemo(() => ["Row", ...headers], [headers]);
  const { pages, current, slice } = slicePage(filtered, page, 50);
  return (
    <ToolSection label="CSV inspector" hint="Read UTF-8 CSV up to 256 KiB, 5,000 rows and 200 columns. Quoted fields and multiline cells are supported. Filtering never changes the source file.">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault(); setLoaded(null);
        void action.run((s) => platform("/text?path=" + encodeURIComponent(path), "GET", undefined, s), (f) => {
          setLoaded({ path: f.path, rows: parseCsv(f.text, delimiter) }); setPage(0); setColumn(-1); setQuery("");
        });
      }}>
        <Field label="CSV file path" required disabled={action.busy} value={path} onChange={(e) => setPath(e.target.value)} />
        <SelectField label="Delimiter" value={delimiter} disabled={action.busy} onChange={setDelimiter} options={DELIMITERS} />
        <Button disabled={action.busy}>Inspect CSV</Button>
        {action.busy ? <Button type="button" variant="outline" onClick={action.cancel}>Cancel loading CSV</Button> : null}
      </form>
      <ActionStatus error={action.error} />
      {loaded ? (
        <>
          <h3 className="font-mono break-all">{loaded.path}</h3>
          <CheckField label="First row contains headers" checked={header} onChange={(v) => { setHeader(v); setPage(0); }} />
          <div className="flex flex-wrap gap-3">
            <Field label="Filter CSV rows" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
            <SelectField label="Filter column" value={column} onChange={(v) => { setColumn(Number(v)); setPage(0); }} options={columnOptions} />
          </div>
          <p role="status" className="text-sm">{query !== deferredQuery ? "Filtering… · " : ""}{filtered.length} matching rows · {width} columns · Page {current + 1} of {pages}</p>
          {irregular ? <p className="text-sm">Rows have different column counts. Missing cells are shown empty.</p> : null}
          <CsvDownload rows={exportRows} page={current} headers={headers} hasHeader={header} />
          <CsvProfile rows={dataRows} headers={headers} />
          <DataTable label="CSV preview" scroll="max-h-96" headers={tableHeaders}>
            {slice.map((r) => (
              <TableRow className="border-t" key={r.index}>
                <TableHead scope="row">{r.index}</TableHead>
                {headers.map((_, i) => <TableCell key={i} className="max-w-80 break-words whitespace-pre-wrap">{r.cells[i] ?? ""}</TableCell>)}
              </TableRow>
            ))}
          </DataTable>
          <Pager page={current} pages={pages} onPage={setPage} label="CSV rows" />
        </>
      ) : null}
    </ToolSection>
  );
}

export function CsvToJson() {
  const [delimiter, setDelimiter] = useState(","), action = useAction();
  const [loaded, setLoaded] = useState<({ path: string } & ReturnType<typeof csvToJson>) | null>(null);
  return (
    <ToolSection label="CSV to JSON" hint="Convert a header-based CSV into JSON records. Values remain strings, preserving leading zeros and large numbers. Headers must be unique and nonempty; uneven rows are rejected. Output is limited to 1 MiB.">
      <SelectField label="Conversion delimiter" value={delimiter} onChange={setDelimiter} options={DELIMITERS} />
      <TextToolSource label="CSV conversion" onLoad={(file) => setLoaded({ path: file.path, ...csvToJson(parseCsv(file.text, delimiter)) })} />
      {loaded ? (
        <>
          <h3 className="font-mono break-all">{loaded.path}</h3>
          <p role="status">{loaded.rows} records · {loaded.columns} columns</p>
          <PreviewExport
            text={loaded.text} filename="converted-records.json" mime="application/json" downloadLabel="Download JSON records"
            note="Preview shows the first 12,000 characters. Downloads contain every record. Source file remains unchanged."
            copyLabel="Copy JSON records" copyNotice="JSON records copied." action={action}
          />
        </>
      ) : null}
      <ActionStatus error={action.error} notice={action.notice} />
    </ToolSection>
  );
}
