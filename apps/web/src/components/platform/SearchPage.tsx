import { useState } from "react";
import { AdvancedSettings } from "~/components/ui/advanced-settings";
import { Button } from "~/components/ui/button";
import { FileLink } from "~/components/ui/file-link";
import { Select, SelectItem } from "~/components/ui/select";
import { DetailSurface, Empty, Field, Page, platform, useAction, useData } from "./shared";

type SearchFilters = { q: string; path: string; type: string; tag: string; kind?: string; minSize?: string; maxSize?: string; after?: string; before?: string };
const EMPTY: SearchFilters = { q: "", path: "/", type: "", tag: "", minSize: "", maxSize: "", after: "", before: "", kind: "" };

export function SearchPage() {
  const [filters, setFilters] = useState<SearchFilters>(EMPTY), [active, setActive] = useState<SearchFilters | null>(null);
  const [items, setItems] = useState<any[]>([]), [next, setNext] = useState<string | null>(null), [searched, setSearched] = useState(false);
  const [tagPath, setTagPath] = useState(""), [tags, setTags] = useState(""), action = useAction();
  const change = (key: keyof SearchFilters, value: string) => setFilters((old) => ({ ...old, [key]: value }));

  async function search(cursor?: string, values: SearchFilters = filters) {
    if (values.minSize && values.maxSize && Number(values.minSize) > Number(values.maxSize)) throw new Error("Minimum bytes must not exceed maximum bytes.");
    if (values.after && values.before && values.after > values.before) throw new Error("The start date must not be after the end date.");
    const query = new URLSearchParams({ q: values.q, path: values.path });
    for (const key of ["type", "tag", "kind", "minSize", "maxSize"] as const) if (values[key]) query.set(key, values[key]!);
    if (values.after) query.set("modifiedAfter", String(Date.parse(values.after + "T00:00:00Z")));
    if (values.before) query.set("modifiedBefore", String(Date.parse(values.before + "T23:59:59.999Z")));
    if (cursor) query.set("cursor", cursor);
    const data = await platform("/search?" + query);
    setItems((old) => (cursor ? [...old, ...data.results] : data.results)); setNext(data.nextCursor); setSearched(true); setActive({ ...values });
  }

  const activeFilters = Object.entries(filters).filter(([k, v]) => k !== "q" && v && !(k === "path" && v === "/")).length;
  const fieldSpecs = [
    ["path", "Folder", { required: true }], ["type", "Content type", { placeholder: "text/plain" }], ["tag", "Tag", {}],
    ["minSize", "Minimum bytes", { type: "number", min: "0", step: "1" }], ["maxSize", "Maximum bytes", { type: "number", min: "0", step: "1" }],
    ["after", "Modified on/after (UTC)", { type: "date" }], ["before", "Modified on/before (UTC)", { type: "date" }],
  ] as const;

  return (
    <Page title="Search" description="Find a file by name or content. Narrow the results only when you need to." error={action.error} notice={action.notice}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void action.run(() => search()); }}>
        <Field label="Search files" value={filters.q} maxLength={200} onChange={(e) => change("q", e.target.value)} placeholder="release notes" />
        <AdvancedSettings title="Filters" summary={`${activeFilters} active · Folder, type, tags, size, and dates`}>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {fieldSpecs.slice(0, 3).map(([k, label, props]) => <Field key={k} label={label} value={filters[k] ?? ""} onChange={(e) => change(k, e.target.value)} {...props} />)}
            <label className="grid gap-2 text-sm">Entry kind<Select aria-label="Entry kind" value={filters.kind ?? ""} onValueChange={(v) => change("kind", v)}><SelectItem value="">Files and folders</SelectItem><SelectItem value="file">Files only</SelectItem><SelectItem value="folder">Folders only</SelectItem></Select></label>
            {fieldSpecs.slice(3).map(([k, label, props]) => <Field key={k} label={label} value={filters[k] ?? ""} onChange={(e) => change(k, e.target.value)} {...props} />)}
          </div>
          <p className="section-copy">Text files up to 1 MiB are indexed within a minute.</p>
        </AdvancedSettings>
        <div className="flex gap-3">
          <Button disabled={action.busy}>Search</Button>
          <Button type="button" variant="outline" disabled={action.busy} onClick={() => { setFilters(EMPTY); setActive(null); setItems([]); setNext(null); setSearched(false); }}>Reset filters</Button>
        </div>
      </form>
      <AdvancedSettings title="Saved searches" summary="Save these filters or return to a previous search.">
        <SavedSearches filters={filters} busy={action.busy} onApply={(saved) => { const v = { ...EMPTY, ...saved }; setFilters(v); void action.run(() => search(undefined, v)); }} />
      </AdvancedSettings>
      {active && JSON.stringify(active) !== JSON.stringify(filters) && <p role="status" className="text-sm text-muted-foreground">Showing the last search. Press Search to apply your changed filters.</p>}
      {items.length ? (
        <ul className="divide-y">
          {items.map((item) => (
            <li className="space-y-2 py-4" key={item.id}>
              <FileLink path={item.path} kind={item.kind} />
              <p className="text-xs text-muted-foreground">{item.contentType ?? item.kind} · {item.size ?? 0} bytes · {new Date(item.updatedAt).toLocaleString()} · {item.tags.join(", ")}</p>
              {item.excerpt && <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{item.excerpt}</p>}
              <Button size="sm" variant="outline" onClick={() => { setTagPath(item.path); setTags(item.tags.join(", ")); }}>Edit tags</Button>
            </li>
          ))}
        </ul>
      ) : <Empty loading={action.busy} text={searched ? "No files match these filters." : "Enter a search, or leave it blank to browse files."} />}
      {next && active && <Button disabled={action.busy} variant="outline" onClick={() => void action.run(() => search(next, active))}>Load more</Button>}
      {tagPath && (
        <DetailSurface key={tagPath} label="Edit file tags">
          <form className="grid gap-4 rounded-xl border p-4" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { await platform("/tags", "PUT", { path: tagPath, tags: tags.split(",").map((v) => v.trim()).filter(Boolean) }); action.setNotice("Tags saved. Search will update within a minute."); }); }}>
            <div className="flex items-center justify-between"><h2 className="font-semibold">File tags</h2><Button type="button" variant="ghost" onClick={() => setTagPath("")}>Close tag editor</Button></div>
            <Field label="File path" required value={tagPath} onChange={(e) => setTagPath(e.target.value)} />
            <Field label="Tags, separated by commas" value={tags} onChange={(e) => setTags(e.target.value)} />
            <Button disabled={action.busy} className="w-fit">Save tags</Button>
          </form>
        </DetailSurface>
      )}
    </Page>
  );
}

function SavedSearches({ filters, onApply, busy }: { filters: SearchFilters; onApply: (filters: SearchFilters) => void; busy: boolean }) {
  const data = useData("/saved-searches", "searches"), action = useAction(), [name, setName] = useState(""), [editing, setEditing] = useState<string | null>(null);
  return (
    <section className="space-y-3 rounded-xl border p-4" aria-label="Saved searches">
      <h2 className="font-semibold">Saved searches</h2>
      <p className="text-sm text-muted-foreground">Save the current filters for this workspace. Only you can see them.</p>
      {(action.error || data.error) && <p role="alert">{action.error || data.error}</p>}
      {action.notice && <p role="status">{action.notice}</p>}
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { await platform("/saved-searches" + (editing ? "/" + editing : ""), editing ? "PATCH" : "POST", editing ? { name } : { name, filters }); setName(""); setEditing(null); await data.refresh(); action.setNotice(editing ? "Search renamed." : "Search saved."); }); }}>
        <Field label={editing ? "Rename saved search" : "Search name"} maxLength={100} required value={name} onChange={(e) => setName(e.target.value)} />
        <Button disabled={action.busy || busy}>{editing ? "Save name" : "Save current filters"}</Button>
        {editing && <Button type="button" variant="ghost" onClick={() => { setEditing(null); setName(""); }}>Cancel rename</Button>}
      </form>
      {data.loading ? <p role="status">Loading saved searches…</p> : !data.items.length ? <p className="text-sm text-muted-foreground">No saved searches yet.</p> : null}
      <ul className="divide-y">
        {data.items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-2 py-2">
            <Button variant="outline" disabled={busy || action.busy} onClick={() => onApply(item.filters)}>{item.name}</Button>
            <span className="text-xs font-mono break-all">{item.filters.path}</span>
            <Button variant="ghost" disabled={action.busy} onClick={() => { setEditing(item.id); setName(item.name); }}>Rename {item.name}</Button>
            <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(async () => { await platform("/saved-searches/" + item.id, "DELETE"); if (editing === item.id) { setEditing(null); setName(""); } await data.refresh(); })}>Delete {item.name}</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
