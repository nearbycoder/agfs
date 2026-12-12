import { useEffect, useMemo, useRef, useState } from "react";
import { accountSummarySchema, type AccountSummary } from "@agfs/contracts";
import { Link, Outlet, useLocation, useNavigate } from "@tanstack/react-router";
import { BookOpen, Bot, FileCheck, Folder, Gauge, HardDrive, KeyRound, Link2, LogOut, Menu, Play, Search, ShieldCheck, Star, Users, Webhook, X, type LucideIcon } from "lucide-react";
import { Brand } from "./Brand";
import { ThemeToggle } from "./ThemeToggle";
import { platform } from "~/components/platform/shared";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Select, SelectItem } from "~/components/ui/select";
import { authClient } from "~/lib/auth-client";
import { fileSearchCommands, formatBytes } from "~/lib/browser-helpers";
import { agentTools, browserFeatures } from "~/lib/tool-catalogs";

type Command = { label: string; href: string; keywords?: string; id?: string };
type NavItem = { href: string; icon: LucideIcon; label: string };
const nav = (href: string, icon: LucideIcon, label: string): NavItem => ({ href, icon, label });
const GROUPS = [
  { label: "Workspace", heading: "Your workspace", items: [nav("/app/files", Folder, "Files"), nav("/app/library", Star, "Library"), nav("/app/search", Search, "Search"), nav("/app/tools", FileCheck, "File tools"), nav("/app/shares", Link2, "Shares"), nav("/app/recovery", HardDrive, "Trash & versions")] },
  { label: "Automation", heading: "Automation", items: [nav("/app/agent-tools", Bot, "Agent workbench"), nav("/app/runs", Play, "Agent runs"), nav("/app/drafts", FileCheck, "Draft changes"), nav("/app/tokens", KeyRound, "Tokens"), nav("/app/budgets", Gauge, "Agent budgets"), nav("/app/webhooks", Webhook, "Webhooks")] },
  { label: "Manage", heading: "Manage", items: [nav("/app/workspaces", Users, "Workspaces"), nav("/app/storage", HardDrive, "Storage insights"), nav("/app/activity", ShieldCheck, "Activity"), nav("/app/operations", Gauge, "Operations & recovery")] },
];
const NAVIGATION = GROUPS.flatMap((g) => g.items);
const TOOL_COMMANDS: Command[] = [
  ...browserFeatures.map((t) => ({ label: t.label, href: "/app/tools#" + t.id, keywords: t.description })),
  ...agentTools.map((t) => ({ label: t.label, href: "/app/agent-tools#" + t.id, keywords: t.description })),
  ...([
    ["Encoding workbench", "encoding-workbench"], ["SHA-256 verification", "file-integrity"], ["JSON structural comparison", "json-compare"],
    ["JSON Pointer extraction", "json-pointer"], ["JSONL log explorer", "jsonl-explorer"], ["JSON to CSV", "json-to-csv"], ["CSV to JSON", "csv-to-json"],
    ["Markdown reading room", "markdown-reader"], ["Write or edit text", "text-editor", "new file"], ["Create from template", "file-templates"],
    ["Inspect CSV", "csv-inspector", "table spreadsheet"], ["Inspect JSON", "json-inspector", "validate format"],
    ["Compare text files", "text-comparison", "diff"], ["Annotate a file", "file-notes", "notes"],
  ] as [string, string, string?][]).map(([label, hash, keywords]) => ({ label, href: "/app/tools#" + hash, keywords })),
];

function CommandPalette({ navigation }: { navigation: Command[] }) {
  const dialog = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null), navigate = useNavigate();
  const [query, setQuery] = useState(""), [active, setActive] = useState(0), [isOpen, setIsOpen] = useState(false), [searching, setSearching] = useState(false);
  const [remote, setRemote] = useState<{ query: string; commands: Command[]; error: string; more: boolean } | null>(null);
  const needle = query.trim();
  useEffect(() => {
    if (!isOpen || needle.length < 2) { setRemote(null); setSearching(false); return; }
    const c = new AbortController(); setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const d = await platform("/search?" + new URLSearchParams({ q: needle, path: "/" }), "GET", undefined, c.signal);
        if (!c.signal.aborted) setRemote({ query: needle, commands: fileSearchCommands(d.results), error: "", more: (d.results?.length ?? 0) > 20 || !!d.nextCursor });
      } catch (e) { if (!c.signal.aborted) setRemote({ query: needle, commands: [], error: e instanceof Error ? e.message : "File search unavailable.", more: false }); }
      finally { if (!c.signal.aborted) setSearching(false); }
    }, 250);
    return () => { window.clearTimeout(timer); c.abort(); };
  }, [isOpen, needle]);

  const indexedCommands = useMemo(
    () => [...navigation, ...TOOL_COMMANDS].map((c) => ({ command: c, search: (c.label + " " + (c.keywords ?? "")).toLowerCase() })),
    [navigation],
  );
  const currentRemote = isOpen && remote?.query === needle ? remote : null;
  const commands = useMemo(() => {
    const lower = needle.toLowerCase();
    const local = lower ? indexedCommands.filter((c) => c.search.includes(lower)).map((c) => c.command) : indexedCommands.map((c) => c.command);
    return currentRemote?.commands.length ? [...local, ...currentRemote.commands] : local;
  }, [indexedCommands, needle, currentRemote]);
  const selected = Math.min(active, Math.max(0, commands.length - 1));
  const open = () => { setRemote(null); setIsOpen(true); setQuery(""); setActive(0); dialog.current?.showModal(); input.current?.focus(); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !e.altKey && !e.isComposing) { e.preventDefault(); dialog.current?.open ? dialog.current.close() : open(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { if (dialog.current?.open) document.getElementById("command-" + selected)?.scrollIntoView({ block: "nearest" }); }, [selected, query, commands.length]);
  const execute = (command: Command) => {
    dialog.current?.close();
    const t = new URL(command.href, window.location.origin);
    void navigate({ to: t.pathname, hash: t.hash.slice(1), search: Object.fromEntries(t.searchParams) });
  };
  return (
    <>
      <Button variant="outline" aria-label="Find a command" className="command-trigger gap-3 border-transparent bg-muted/70 px-3 shadow-none hover:border-border" onClick={open}>
        <Search /><span className="hidden md:inline text-muted-foreground">Search anything…</span>
        <kbd className="hidden rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">⌘ / Ctrl K</kbd>
      </Button>
      <dialog ref={dialog} aria-labelledby="commands-title" className="command-dialog m-auto w-[calc(100%_-_2rem)] max-w-[34rem] rounded-xl border bg-card p-5 text-foreground shadow-xl backdrop:bg-black/60" onClose={() => { setIsOpen(false); setRemote(null); }} onClick={(e) => { if (e.target === dialog.current) dialog.current.close(); }}>
        <div className="mb-4 flex items-center justify-between"><h2 id="commands-title" className="font-semibold">Commands & files</h2><Button variant="ghost" onClick={() => dialog.current?.close()}>Close</Button></div>
        <label className="grid gap-2 text-sm">
          Search commands and files
          <input ref={input} maxLength={200} className="rounded-lg border bg-transparent p-3" value={query} role="combobox" aria-expanded="true" aria-controls="command-results" aria-autocomplete="list" aria-activedescendant={commands.length ? "command-" + selected : undefined} onChange={(e) => { setQuery(e.target.value); setActive(0); }} onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setActive(commands.length ? (selected + (e.key === "ArrowDown" ? 1 : -1) + commands.length) % commands.length : 0); }
            else if (e.key === "Enter" && commands[selected]) { e.preventDefault(); execute(commands[selected]); }
          }} />
        </label>
        <ul id="command-results" role="listbox" aria-label="Matching commands" className="mt-3 max-h-80 overflow-auto">
          {commands.map((c, i) => (
            <li id={"command-" + i} role="option" aria-selected={selected === i} key={c.id ?? c.href}>
              <button type="button" className={"w-full rounded-lg px-3 py-2 text-left text-sm break-all " + (selected === i ? "bg-muted" : "")} onMouseEnter={() => setActive(i)} onClick={() => execute(c)}>{c.label}</button>
            </li>
          ))}
        </ul>
        {searching && <p role="status" className="py-2 text-sm">Searching workspace files…</p>}
        {currentRemote?.error && <p role="alert" className="py-2 text-sm">{currentRemote.error}</p>}
        {currentRemote?.more && <p className="py-2 text-xs text-muted-foreground">Showing the first 20 file matches. Refine your query or use the Search page for more results.</p>}
        {!commands.length && !searching && <p role="status" className="py-4 text-sm">No matching commands or files.</p>}
        <p className="mt-3 text-xs text-muted-foreground">Type 2 characters to search this workspace. File results open their containing folder. ↑ ↓ to choose · Enter to open · Escape to close</p>
      </dialog>
    </>
  );
}

export function AppShell() {
  const mobileNav = useRef<HTMLDialogElement>(null), location = useLocation(), session = authClient.useSession();
  const [account, setAccount] = useState<AccountSummary | null>(null), [error, setError] = useState(""), [switching, setSwitching] = useState(false);
  const [workspaces, setWorkspaces] = useState<{ id: string; name: string }[]>([]), [workspace, setWorkspace] = useState("personal");
  useEffect(() => {
    const c = new AbortController();
    const get = async (url: string, optionalOwner = false) => {
      const r = await fetch(url, { signal: c.signal });
      if (optionalOwner && r.status === 403) return null;
      const v = await r.json();
      if (!r.ok) throw new Error(v.error ?? "Could not load workspace");
      return v;
    };
    const onErr = (e: Error) => { if (!c.signal.aborted) setError(e.message); };
    void get("/api/v1/platform/workspaces").then((v) => !c.signal.aborted && setWorkspaces(v.workspaces)).catch(onErr);
    // Account totals are owner-only and must not block editor/viewer workspace display.
    void get("/api/v1/account", true).then((v) => !c.signal.aborted && setAccount(v ? accountSummarySchema.parse(v) : null)).catch(onErr);
    void get("/api/v1/whoami").then((v) => !c.signal.aborted && setWorkspace(v.workspaceId ?? "personal")).catch((e) => { if (!c.signal.aborted) { setError(e.message); setWorkspace("unavailable"); } });
    return () => c.abort();
  }, [session.data?.user.id]);
  useEffect(() => { mobileNav.current?.close(); }, [location.pathname, location.hash]);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)"), close = () => { if (mq.matches) mobileNav.current?.close(); };
    mq.addEventListener("change", close); return () => mq.removeEventListener("change", close);
  }, []);
  async function selectWorkspace(selected: string) {
    setSwitching(true); setError("");
    try {
      const r = await fetch("/api/v1/platform/workspaces/select", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace: selected }) });
      if (!r.ok) throw new Error((await r.json()).error);
      window.location.reload();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not switch workspace"); setSwitching(false); }
  }
  const ratio = account ? Math.min(100, (100 * account.storageUsedBytes) / Math.max(1, account.storageLimitBytes)) : 0;
  const { advancedOpen, activeGroup, activeLabel } = useMemo(() => {
    const p = location.pathname;
    const adv = GROUPS.slice(1).some((g) => g.items.some((i) => p.startsWith(i.href)));
    const grp = GROUPS.find((g) => g.items.some((i) => p.startsWith(i.href)));
    const lbl = NAVIGATION.find((i) => p.startsWith(i.href))?.label ?? "Workspace";
    return { advancedOpen: adv, activeGroup: grp, activeLabel: lbl };
  }, [location.pathname]);
  const renderGroup = (g: (typeof GROUPS)[number]) => (
    <div key={g.label}>
      <p className="workspace-nav-label">{g.heading}</p>
      {g.items.map((item) => <Link key={item.href} to={item.href} className="workspace-link" aria-current={location.pathname.startsWith(item.href) ? "page" : undefined}><item.icon className="size-4 shrink-0" />{item.label}</Link>)}
    </div>
  );
  const sidebar = (
    <>
      <div className="flex h-16 shrink-0 items-center justify-between border-b px-5">
        <Brand />
        <span className="hidden rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-muted-foreground lg:inline">Workspace</span>
        <Button className="lg:hidden" variant="ghost" size="icon" aria-label="Close navigation" onClick={() => mobileNav.current?.close()}><X /></Button>
      </div>
      <div className="workspace-switcher px-3 pt-4">
        <label className="grid gap-2 text-xs font-medium text-muted-foreground">
          <span className="sr-only">Workspace</span>
          <Select aria-label="Active workspace" disabled={switching} value={workspace} onValueChange={(v) => void selectWorkspace(v)}>
            {workspace === "unavailable" && <SelectItem value="unavailable" disabled>Choose a workspace</SelectItem>}
            <SelectItem value="personal">Personal workspace</SelectItem>
            {workspaces.map((w) => <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>)}
          </Select>
        </label>
        {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      </div>
      <nav aria-label="Workspace navigation" className="workspace-nav">
        {renderGroup(GROUPS[0])}
        <Disclosure key={String(advancedOpen)} defaultOpen={advancedOpen} className="advanced-navigation">
          <DisclosureSummary>Automation & settings</DisclosureSummary>{GROUPS.slice(1).map(renderGroup)}
        </Disclosure>
      </nav>
      <div className="shrink-0 border-t p-4">
        {account && (
          <Link to="/app/storage" className="mb-4 block rounded-lg border bg-card p-3 transition-colors hover:border-input">
            <div className="flex justify-between text-xs"><span>Storage</span><span>{Math.round(ratio)}%</span></div>
            <div className="my-2 h-1 overflow-hidden rounded-full bg-border" role="meter" aria-label="Storage used" aria-valuenow={Math.round(ratio)} aria-valuemin={0} aria-valuemax={100}><div className="h-full bg-primary" style={{ width: ratio + "%" }} /></div>
            <p className="text-[11px] text-muted-foreground">{formatBytes(account.storageUsedBytes)} of {formatBytes(account.storageLimitBytes)} · {account.planName}</p>
          </Link>
        )}
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">{(session.data?.user.name || session.data?.user.email || "A").slice(0, 1).toUpperCase()}</span>
          <div className="min-w-0 flex-1"><p className="truncate text-xs font-medium">{session.data?.user.name || "Your account"}</p><p className="truncate text-[10px] text-muted-foreground">{session.data?.user.email}</p></div>
          <Button size="icon" variant="ghost" aria-label="Sign out" onClick={() => void authClient.signOut().then(() => { window.location.href = "/"; })}><LogOut /></Button>
        </div>
      </div>
    </>
  );
  return (
    <div className="workspace-layout">
      <aside className="workspace-sidebar">{sidebar}</aside>
      <dialog ref={mobileNav} aria-label="Workspace menu" className="workspace-mobile-nav fixed inset-y-0 left-0 m-0 h-dvh max-h-none w-72 max-w-[90vw] border-r bg-card p-0 text-foreground open:flex open:flex-col" onClick={(e) => { if (e.target === mobileNav.current) mobileNav.current.close(); }}>{sidebar}</dialog>
      <header className="workspace-topbar">
        <div className="flex min-w-0 items-center gap-3">
          <Button size="icon" variant="ghost" className="lg:hidden" aria-label="Open navigation" onClick={() => mobileNav.current?.showModal()}><Menu /></Button>
          <span className="hidden text-xs text-muted-foreground sm:inline">{activeGroup?.label}</span>
          <span className="hidden text-border sm:inline">/</span>
          <span className="truncate text-sm font-medium">{activeLabel}</span>
        </div>
        <div className="flex items-center gap-2">
          <CommandPalette navigation={NAVIGATION} />
          <Button asChild variant="ghost" size="icon" className="hidden sm:inline-flex"><Link to="/cli" aria-label="CLI documentation"><BookOpen /></Link></Button>
          <ThemeToggle />
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className="workspace-content"><Outlet /></main>
    </div>
  );
}
