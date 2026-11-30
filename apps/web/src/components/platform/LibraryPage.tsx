import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, FilePenLine, FolderOpen, Search } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { FileLink } from "~/components/ui/file-link";
import { Select, SelectItem } from "~/components/ui/select";
import { formatBytes } from "~/lib/browser-helpers";
import { Empty, Field, Page, platform, useAction, useData } from "./shared";

type Collection = { id: string; name: string; count: number };
const LAUNCHERS = [
  ["/app/files", "Browse files", "Pick up where you left off", FolderOpen],
  ["/app/search", "Find an artifact", "Search names, text, and tags", Search],
  ["/app/tools", "Open the workbench", "Inspect, edit, and compare", FilePenLine],
] as const;

export function LibraryPage() {
  const [path, setPath] = useState(""), favorites = useData("/favorites", "favorites"), action = useAction();
  return (
    <Page title="Library" description="Your favorites in this workspace. Favorites follow files when they move and disappear when the file is deleted." error={action.error || favorites.error} notice={action.notice}>
      <nav aria-label="Start from your library" className="grid gap-3 lg:grid-cols-3">
        {LAUNCHERS.map(([to, title, copy, Icon]) => (
          <Link key={to} to={to} className="workspace-launcher">
            <Icon className="size-5 shrink-0 text-muted-foreground" />
            <span><span className="block text-sm font-semibold">{title}</span><span className="mt-1 block text-xs text-muted-foreground">{copy}</span></span>
            <ArrowUpRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
          </Link>
        ))}
      </nav>
      <div className="flex items-center justify-between"><h2 className="font-semibold">Favorites</h2><span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">{favorites.items.length} pinned</span></div>
      <Disclosure>
        <DisclosureSummary><span><span className="block font-semibold">Add a favorite</span><span className="mt-1 block text-xs font-normal text-muted-foreground">Pin a file or folder for quick access.</span></span></DisclosureSummary>
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { await platform("/favorites", "PUT", { path }); setPath(""); await favorites.refresh(); action.setNotice("Favorite added."); }); }}>
          <Field label="File or folder path" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/reports" required />
          <Button disabled={action.busy}>Add favorite</Button>
        </form>
      </Disclosure>
      <ul className="divide-y">
        {favorites.items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <FileLink path={item.path} kind={item.kind} />
            <Button variant="outline" disabled={action.busy} onClick={() => void action.run(async () => { await platform("/favorites", "DELETE", { path: item.path }); await favorites.refresh(); })}>Remove favorite</Button>
          </li>
        ))}
      </ul>
      {!favorites.items.length && <Empty loading={favorites.loading} text="Add a favorite to keep important files and folders close." />}
      <RecentFiles />
      <Collections />
    </Page>
  );
}

function RecentFiles() {
  const data = useData("/recent-files", "recent"), action = useAction();
  return (
    <section className="space-y-4" aria-label="Recent files">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Recent files</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={data.loading || action.busy} onClick={() => void data.refresh()}>Refresh recent files</Button>
          <Button variant="outline" disabled={!data.items.length || action.busy} onClick={() => { if (window.confirm("Clear your recent file history in this workspace? Files remain unchanged.")) void action.run(async () => { await platform("/recent-files", "DELETE", { clear: true }); await data.refresh(); action.setNotice("Recent history cleared."); }); }}>Clear recent history</Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">Your last 100 files opened in text tools or downloaded through a web session, in this workspace. History follows renamed files; removed files disappear. Agent token activity is excluded.</p>
      {(action.error || data.error) && <p role="alert">{action.error || data.error}</p>}
      {action.notice && <p role="status">{action.notice}</p>}
      <ul className="divide-y">
        {data.items.map((file) => (
          <li key={file.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0"><FileLink path={file.path} kind="file" /><p className="text-xs text-muted-foreground">{formatBytes(file.size ?? 0)} · Opened {new Date(file.openedAt).toLocaleString()}</p></div>
            <Button variant="outline" disabled={action.busy} aria-label={"Remove recent " + file.path} onClick={() => void action.run(async () => { await platform("/recent-files", "DELETE", { entryId: file.id }); await data.refresh(); })}>Remove from history</Button>
          </li>
        ))}
      </ul>
      {!data.items.length && <Empty loading={data.loading} text="Files you open in text tools or download will appear here." />}
    </section>
  );
}

function Collections() {
  const data = useData("/collections", "collections"), action = useAction(), [name, setName] = useState(""), [selected, setSelected] = useState("");
  const current = data.items.find((c) => c.id === selected) as Collection | undefined;
  return (
    <section className="space-y-4 rounded-xl border p-4" aria-label="Collections">
      <h2 className="font-semibold">Collections</h2>
      <p className="text-sm text-muted-foreground">Group files and folders without moving or copying them. Collections are personal to you in this workspace.</p>
      {(action.error || data.error) && <p role="alert">{action.error || data.error}</p>}
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { const c = await platform("/collections", "POST", { name }); await data.refresh(); setSelected(c.id); setName(""); }); }}>
        <Field label="New collection name" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        <Button disabled={action.busy}>Create collection</Button>
      </form>
      <label className="grid gap-2 text-sm">
        Collection
        <Select placeholder="Choose a collection" aria-label="Collection" value={selected} onValueChange={setSelected}>
          <SelectItem value="">Choose a collection</SelectItem>
          {data.items.map((c) => <SelectItem key={c.id} value={c.id}>{c.name} ({c.count})</SelectItem>)}
        </Select>
      </label>
      {!data.items.length && <Empty loading={data.loading} text="Create a collection for a project, review, or handoff." />}
      {current && <CollectionDetails key={current.id} collection={current} refresh={data.refresh} removed={() => setSelected("")} />}
    </section>
  );
}

function CollectionDetails({ collection, refresh, removed }: { collection: Collection; refresh: () => Promise<void>; removed: () => void }) {
  const endpoint = "/collections/" + collection.id, data = useData(endpoint + "/items", "items"), action = useAction();
  const [name, setName] = useState(collection.name), [path, setPath] = useState("");
  return (
    <div className="space-y-4">
      {(action.error || data.error) && <p role="alert">{action.error || data.error}</p>}
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { await platform(endpoint, "PATCH", { name }); await refresh(); }); }}>
        <Field label="Collection name" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        <Button variant="outline" disabled={action.busy || name === collection.name}>Rename collection</Button>
      </form>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.run(async () => { await platform(endpoint + "/items", "PUT", { path }); setPath(""); await data.refresh(); await refresh(); }); }}>
        <Field label="Add file or folder path" required value={path} onChange={(e) => setPath(e.target.value)} />
        <Button disabled={action.busy}>Add to collection</Button>
      </form>
      <ul className="divide-y">
        {data.items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <FileLink path={item.path} kind={item.kind} />
            <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(async () => { await platform(endpoint + "/items", "DELETE", { entryId: item.id }); await data.refresh(); await refresh(); })}>Remove from collection</Button>
          </li>
        ))}
      </ul>
      {!data.items.length && <Empty loading={data.loading} text="This collection is empty. Add an existing file or folder." />}
      <Button variant="outline" disabled={action.busy} onClick={() => { if (window.confirm("Delete this collection? The files themselves will remain.")) void action.run(async () => { await platform(endpoint, "DELETE"); removed(); await refresh(); }); }}>Delete collection</Button>
    </div>
  );
}
