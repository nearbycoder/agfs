import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import type {
  AbandonUploadsResult, AlertAcknowledgementResult, AlertAttention, AlertSnoozeResult,
  BackgroundPolicyResult, BudgetBatchResult, BudgetHistoryResult, BudgetPreflightResult,
  BudgetTokensResult, BudgetTokenSummary, FailureRetryResult, IndexDiagnostic,
  IndexDiagnosticsResult, IndexingPolicyResult, MaintenanceStatusResult, OperationMetricsResult,
  QueueFailure, ReindexPlanResult, RetentionExpiryResult, RetentionReference,
  RetentionReferencesResult, UploadInventoryResult, UploadReservation, WebhookCleanupResult,
} from "@agfs/contracts";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Disclosure, DisclosureSummary } from "~/components/ui/disclosure";
import { Select, SelectItem } from "~/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { Textarea } from "~/components/ui/textarea";
import { formatBytes, useBrowserRead } from "~/lib/browser-helpers";
import {
  appendOperationPage, budgetEditor, connectOperations, createOperationReview, metricWindow,
  operationInteger, operationQuery, operationTime, readBudgetTokenPage, reviewedBudgetUpdates,
  reviewedReindexRequest, selectedOperationIds,
  type BudgetDraft, type OperationPage, type OperationsClient, type ReindexReviewRequest,
} from "~/lib/browser-operations";
import { ResultPageControls, useResultPage } from "./ResultPage";
import { Field } from "./shared";

export type OperationAlert = AlertAttention & { id: string; message: string; resolved_at: number | null; created_at: number };
type Column<T> = { label: string; render: (row: T) => ReactNode } | readonly [string, (row: T) => ReactNode];
type SelectOption = string | readonly [string, string];
type Delivery = { id: string; status: string; attempts: number; created_at: number; last_error: string | null };
type AttentionUpdate = (alert: OperationAlert, path: "acknowledge" | "snooze", method: "PUT" | "DELETE", body: () => unknown) => Promise<void>;
type ActionState = { error: string; reading: boolean; writing: boolean; cancel: () => void };

const colParts = <T,>(c: Column<T>): readonly [string, (row: T) => ReactNode] => ("label" in c ? [c.label, c.render] : c);

export function toggleOperationSelection(ids: string[], id: string, checked: boolean, limit: number) {
  return checked ? (ids.includes(id) || ids.length >= limit ? ids : [...ids, id]) : ids.filter((item) => item !== id);
}

function useOperation<T>() {
  const reader = useBrowserRead();
  const [value, setValue] = useState<T | null>(null);
  const [meta, setMeta] = useState<{ writing: boolean; error: string; lane: "read" | "write" | null }>({ writing: false, error: "", lane: null });
  const locked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const clear = () => { reader.cancel(); setValue(null); setMeta((m) => ({ ...m, error: "", lane: null })); };
  const read = async (load: (signal: AbortSignal) => Promise<T>, commit?: (next: T) => void) => {
    if (locked.current) return;
    setMeta((m) => ({ ...m, lane: "read" }));
    await reader.run(load, (next) => { setValue(next); commit?.(next); });
  };
  const write = async (load: () => Promise<T>, commit?: (next: T) => void) => {
    if (locked.current) return;
    locked.current = true;
    reader.cancel();
    setMeta({ writing: true, error: "", lane: "write" });
    try {
      const next = await load();
      if (mounted.current) { setValue(next); commit?.(next); }
    } catch (error) {
      if (mounted.current) setMeta((m) => ({ ...m, error: error instanceof Error ? error.message : "Operation failed" }));
    } finally {
      locked.current = false;
      if (mounted.current) setMeta((m) => ({ ...m, writing: false }));
    }
  };
  return {
    value, setValue, read, write, clear,
    busy: reader.busy || meta.writing, reading: reader.busy, writing: meta.writing, cancel: reader.cancel,
    error: meta.lane === "read" ? reader.error : meta.lane === "write" ? meta.error : "",
  };
}

function useOperationPage<T, P extends OperationPage<T> = OperationPage<T>>() {
  const request = useOperation<P>();
  const load = (get: (signal: AbortSignal) => Promise<P>, more = false) => {
    if (!more) request.clear();
    return request.read(async (signal) => (more ? appendOperationPage(request.value, await get(signal)) : await get(signal)) as P);
  };
  return { ...request, load };
}

function useReviewedOperation<Q, T>() {
  const action = useOperation<T>();
  const [gate] = useState(() => createOperationReview<Q, T>());
  const [review, setReview] = useState<{ scope: string; request: Q; value: T } | null>(null);
  const clear = () => { gate.clear(); setReview(null); action.clear(); };
  const preview = async (scope: string, request: Q, load: (signal: AbortSignal) => Promise<T>, reviewedRequest?: (value: T) => Q) => {
    clear();
    await action.read(load, (value) => setReview(gate.stage(scope, reviewedRequest ? reviewedRequest(value) : request, value)));
  };
  const apply = (scope: string, load: (request: Q) => Promise<T>) =>
    action.write(async () => { const saved = gate.consume(scope); setReview(null); return load(saved.request); });
  const cancel = () => { gate.clear(); setReview(null); action.cancel(); };
  return { ...action, review, clear, preview, apply, cancel };
}

export function OperationFeedback({ action }: { action: ActionState }) {
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (action.error) errorRef.current?.focus(); }, [action.error]);
  return (
    <>
      {action.reading ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-sm">Loading requested view…</p>
          <Button type="button" variant="outline" size="sm" onClick={action.cancel}>Cancel loading</Button>
        </div>
      ) : null}
      {action.writing ? <p role="status" className="text-sm">Applying operation… Keep this page open to see the result.</p> : null}
      {action.error ? <Alert ref={errorRef} tabIndex={-1} variant="destructive"><AlertDescription>{action.error}</AlertDescription></Alert> : null}
    </>
  );
}

export function OperationTable<T>({ label, rows, columns, rowKey, selected, onSelect, disabled = false }: {
  label: string; rows: T[]; columns: readonly Column<T>[]; rowKey: (row: T) => string;
  selected?: string[]; onSelect?: (id: string, checked: boolean) => void; disabled?: boolean;
}) {
  const page = useResultPage(rows);
  const normalized = columns.map(colParts);
  return (
    <div className="space-y-3">
      {!rows.length ? (
        <p role="status" className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No matches in the loaded page. If a next page is available, it may contain matches.</p>
      ) : (
        <Table aria-label={label} scrollClassName="max-h-96">
          <TableHeader><TableRow>{onSelect ? <TableHead>Select</TableHead> : null}{normalized.map(([title]) => <TableHead key={title}>{title}</TableHead>)}</TableRow></TableHeader>
          <TableBody>
            {page.rows.map((row) => (
              <TableRow key={rowKey(row)}>
                {onSelect ? <TableCell><input type="checkbox" aria-label={"Select " + rowKey(row)} checked={selected?.includes(rowKey(row)) ?? false} disabled={disabled} onChange={(e) => onSelect(rowKey(row), e.target.checked)} /></TableCell> : null}
                {normalized.map(([title, render]) => <TableCell key={title} className="max-w-96 break-words whitespace-pre-wrap">{render(row)}</TableCell>)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <ResultPageControls {...page} label={label.toLowerCase()} />
    </div>
  );
}

export const MoreOperations = ({ page, busy, load }: { page: OperationPage<unknown> | null; busy: boolean; load: () => void }) =>
  page?.nextCursor ? (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="outline" disabled={busy || page.results.length >= 500} onClick={load}>Load next page</Button>
      <p className="text-xs text-muted-foreground">More candidates remain. Up to 500 matching rows are retained in this view.</p>
    </div>
  ) : null;

const OpSection = ({ title, copy, border, children }: { title?: string; copy: string; border?: boolean; children: ReactNode }) => (
  <section className={border ? "space-y-4 border-t pt-5" : "space-y-4"}>
    {title ? <h3 className="font-semibold">{title}</h3> : null}
    <p className="section-copy">{copy}</p>
    {children}
  </section>
);
const SelectField = ({ label, ariaLabel, value, disabled, onChange, options }: {
  label: string; ariaLabel?: string; value: string; disabled?: boolean; onChange: (value: string) => void; options: readonly SelectOption[];
}) => (
  <label className="grid gap-2 text-sm">
    {label}
    <Select aria-label={ariaLabel ?? label} value={value} disabled={disabled} onValueChange={onChange}>
      {options.map((opt) => { const [v, text] = typeof opt === "string" ? [opt, opt] : opt; return <SelectItem key={v} value={v}>{text}</SelectItem>; })}
    </Select>
  </label>
);
const CheckField = ({ label, checked, disabled, onChange }: { label: ReactNode; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) => (
  <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />{label}</label>
);
const PanelDisclosure = ({ title, description, id, titleClass = "font-semibold", children }: {
  title: ReactNode; description?: ReactNode; id?: string; titleClass?: string; children: ReactNode;
}) => (
  <Disclosure lazy id={id}>
    <DisclosureSummary>
      {description ? <span className="min-w-0"><span className={`block ${titleClass}`}>{title}</span><span className="mt-1 block text-xs font-normal text-muted-foreground">{description}</span></span> : title}
    </DisclosureSummary>
    {children}
  </Disclosure>
);
const StatList = ({ items, className = "grid gap-2 text-sm sm:grid-cols-2", dtClass }: { items: readonly [string, ReactNode][]; className?: string; dtClass?: string }) => (
  <dl className={className}>{items.map(([label, value]) => <div key={label}><dt className={dtClass}>{label}</dt><dd>{value}</dd></div>)}</dl>
);
const ActionForm = ({ className = "flex flex-wrap items-end gap-3", submitLabel, disabled, onSubmit, children }: {
  className?: string; submitLabel: string; disabled?: boolean; onSubmit: () => void; children: ReactNode;
}) => (
  <form className={className} onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>{children}<Button disabled={disabled}>{submitLabel}</Button></form>
);
function ResultTable<T, R>({ action, busy = action.busy, label, rows, rowKey, columns, status, selected, onSelect, onMore, children }: {
  action: ActionState & { value: T | null; busy: boolean }; busy?: boolean; label: string; rows: R[];
  rowKey: (row: R) => string; columns: readonly Column<R>[]; status?: (value: T) => ReactNode;
  selected?: string[]; onSelect?: (id: string, checked: boolean) => void; onMore?: () => void; children?: ReactNode;
}) {
  return (
    <>
      <OperationFeedback action={action} />
      {action.value ? (
        <>
          {status?.(action.value)}
          <OperationTable label={label} rows={rows} rowKey={rowKey} columns={columns} selected={selected} onSelect={onSelect} disabled={busy} />
          {onMore ? <MoreOperations page={action.value as unknown as OperationPage<unknown>} busy={busy} load={onMore} /> : null}
          {children}
        </>
      ) : null}
    </>
  );
}

function PolicyForm<T>({ title, copy, loadLabel, saveLabel, formClass = "space-y-4", client, path, onLoad, buildBody, children, status }: {
  title?: string; copy: string; loadLabel: string; saveLabel: string; formClass?: string;
  client: OperationsClient; path: string; onLoad: (value: T) => void; buildBody: () => unknown;
  children: (value: T, busy: boolean) => ReactNode; status: (value: T) => ReactNode;
}) {
  const action = useOperation<T>();
  return (
    <OpSection title={title} copy={copy}>
      <Button variant="outline" disabled={action.busy} onClick={() => void action.read((signal) => client.request(path, { signal }), onLoad)}>{loadLabel}</Button>
      {action.value ? (
        <form className={formClass} onSubmit={(e) => { e.preventDefault(); void action.write(() => client.request(path, { method: "PUT", body: buildBody(), mutation: true }), onLoad); }}>
          {children(action.value, action.busy)}
          <Button disabled={action.busy}>{saveLabel}</Button>
          {status(action.value)}
        </form>
      ) : null}
      <OperationFeedback action={action} />
    </OpSection>
  );
}

function ReviewedBatch<T extends { dryRun: boolean }, O>({
  client, action, scope, selected, max, busy, showPreview, endpoint, previewLabel, applyLabel,
  eligibleIds, outcomeLabel, outcomes, outcomeKey, outcomeColumns, header, note,
}: {
  client: OperationsClient; action: ReturnType<typeof useReviewedOperation<{ ids: string[] }, T>>;
  scope: string; selected: string[]; max: number; busy: boolean; showPreview: boolean;
  endpoint: string; previewLabel: string; applyLabel: string; eligibleIds: (value: T) => string[];
  outcomeLabel: string; outcomes: O[]; outcomeKey: (row: O) => string;
  outcomeColumns: readonly Column<O>[]; header: (value: T) => ReactNode; note?: ReactNode;
}) {
  return (
    <>
      {showPreview ? (
        <Button variant="outline" disabled={busy || !selected.length} onClick={() => void action.preview(scope, { ids: [...selected] }, (signal) => client.request(endpoint, { method: "POST", body: { ids: selectedOperationIds(selected, max), dryRun: true }, signal }), (v) => ({ ids: eligibleIds(v) }))}>{previewLabel}</Button>
      ) : null}
      <OperationFeedback action={action} />
      {action.value ? (
        <>
          {header(action.value)}
          <OperationTable label={outcomeLabel} rows={outcomes} rowKey={outcomeKey} columns={outcomeColumns} />
          {note}
          {action.review?.value.dryRun && action.review.scope === scope ? (
            <Button disabled={busy || !action.review.request.ids.length} onClick={() => void action.apply(scope, (saved) => client.request(endpoint, { method: "POST", body: { ...saved, dryRun: false }, mutation: true }))}>{applyLabel}</Button>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function SearchPolicy({ client }: { client: OperationsClient }) {
  const [mode, setMode] = useState("content");
  const [bytes, setBytes] = useState("1048576");
  return (
    <PolicyForm<IndexingPolicyResult>
      copy="Metadata mode skips content indexing. Content mode reads eligible text only up to the selected size. A policy change requires an explicit reindex to update existing documents."
      loadLabel="Load search policy" saveLabel="Save search policy" formClass="grid gap-3 sm:grid-cols-2" client={client} path="/operations/search-policy"
      onLoad={(v) => { setMode(v.mode); setBytes(String(v.maxTextBytes)); }}
      buildBody={() => ({ mode, maxTextBytes: operationInteger(bytes, "Maximum text bytes", 0, 1048576) })}
      status={(v) => v.reindexRequired ? <p role="status" className="text-sm">Policy saved. Preview a scoped reindex below to update existing content.</p> : null}
    >
      {(value, busy) => (
        <>
          <SelectField label="Index content" value={mode} disabled={busy} onChange={setMode} options={[["content", "Eligible text and metadata"], ["metadata", "Metadata only"]]} />
          <Field label="Maximum text bytes" type="number" min={0} max={1048576} required value={bytes} disabled={busy} onChange={(e) => setBytes(e.target.value)} />
          <p className="text-xs text-muted-foreground sm:col-span-2">Revision {value.revision} · {formatBytes(value.maxTextBytes)} maximum. Zero is a deliberate zero-byte threshold.</p>
        </>
      )}
    </PolicyForm>
  );
}

function IndexDiagnostics({ client }: { client: OperationsClient }) {
  const page = useOperationPage<IndexDiagnostic, IndexDiagnosticsResult>();
  const [path, setPath] = useState("/");
  const [state, setState] = useState("all");
  const load = (more = false) => page.load((signal) => client.request("/operations/index", { method: "POST", body: { path, state, cursor: more ? (page.value?.nextCursor ?? undefined) : undefined }, signal }), more);
  return (
    <OpSection copy="Inspect at most 50 candidates per request. State filters apply within each candidate page; an empty page can still have more candidates.">
      <ActionForm className="grid gap-3 sm:grid-cols-2" submitLabel="Inspect index" disabled={page.busy} onSubmit={() => void load()}>
        <Field label="Index folder" value={path} maxLength={4096} required disabled={page.busy} onChange={(e) => { setPath(e.target.value); page.clear(); }} />
        <SelectField label="Index state" value={state} disabled={page.busy} onChange={(v) => { setState(v); page.clear(); }} options={["all", "pending", "failed", "current"]} />
      </ActionForm>
      <ResultTable
        action={page} rows={page.value?.results ?? []} label="Index diagnostics" rowKey={(r) => r.id} onMore={() => void load(true)}
        status={(p) => <p role="status" className="text-xs text-muted-foreground">{p.inspected} candidates inspected in the latest page · {p.results.length} matching rows loaded</p>}
        columns={[["Path", (r) => r.path], ["State / attempts", (r) => `${r.state} · ${r.attempts ?? 0}`], ["Content policy", (r) => r.contentReason], ["Last indexed (UTC)", (r) => operationTime(r.indexedAt)], ["Last error", (r) => r.lastError ?? "—"]]}
      />
    </OpSection>
  );
}

function Reindex({ client }: { client: OperationsClient }) {
  const action = useReviewedOperation<ReindexReviewRequest, ReindexPlanResult>();
  const [path, setPath] = useState("/");
  const [failedOnly, setFailedOnly] = useState(false);
  const [cursor, setCursor] = useState<string | undefined>();
  const [expiryTime, setExpiryTime] = useState(0);
  const expiresAt = action.review?.value.reviewExpiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => setExpiryTime(expiresAt), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const expired = !expiresAt || expiresAt <= Math.max(Date.now(), expiryTime);
  const buildReq = (nextCursor?: string) => ({ path, failedOnly, ...(nextCursor ? { cursor: nextCursor } : {}) });
  const scope = JSON.stringify([client.namespace, buildReq(cursor)]);
  const preview = (nextCursor = cursor) => {
    const next = buildReq(nextCursor);
    setCursor(nextCursor);
    return action.preview(
      JSON.stringify([client.namespace, next]), next,
      (signal) => client.request("/operations/reindex", { method: "POST", body: { ...next, dryRun: true }, signal }),
      (v) => ({ ...next, reviewToken: v.reviewToken ?? undefined, reviewExpiresAt: v.reviewExpiresAt ?? undefined }),
    );
  };
  const reset = () => { setCursor(undefined); action.clear(); };
  return (
    <OpSection copy="Review one page of up to 50 candidates before queueing work. Applying uses a five-minute server review bound to these candidates, revisions, indexing policy, folder, filter and input cursor. Changed or expired reviews are refused. Preview again explicitly after any refusal or uncertain response. It does not process the entire workspace.">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Reindex folder" value={path} required maxLength={4096} disabled={action.busy} onChange={(e) => { setPath(e.target.value); reset(); }} />
        <CheckField label="Only failed index jobs" checked={failedOnly} disabled={action.busy} onChange={(v) => { setFailedOnly(v); reset(); }} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={action.busy} onClick={() => void preview()}>Preview reindex page</Button>
        {cursor ? <Button variant="ghost" disabled={action.busy} onClick={reset}>Start from first page</Button> : null}
      </div>
      <ResultTable
        action={action} rows={action.value?.results ?? []} label="Reindex candidates" rowKey={(r) => r.id}
        status={(v) => <p role="status">{v.dryRun ? "Preview" : "Applied"}: {v.inspected} inspected · {v.results.length} candidates · {v.enqueued} enqueued · at most {v.maximumR2Reads} potential object reads for these candidates</p>}
        columns={[["Path", (r) => r.path], ["Failed attempts", (r) => r.attempts]]}
      >
        <div className="flex flex-wrap gap-3">
          {action.review ? <p role="status" className="w-full text-sm">{expired || !action.review.value.reviewToken ? "Review unavailable or expired. Preview this page again." : `Review expires ${operationTime(expiresAt)}.`}</p> : null}
          {action.review?.value.dryRun && action.review.scope === scope ? (
            <Button disabled={action.busy || !action.review.value.results.length || expired || !action.review.value.reviewToken} onClick={() => void action.apply(scope, (saved) => client.request("/operations/reindex", { method: "POST", body: reviewedReindexRequest(saved), mutation: true }))}>Apply reviewed reindex page</Button>
          ) : null}
          {action.value?.nextCursor ? <Button variant="outline" disabled={action.busy} onClick={() => void preview(action.value!.nextCursor!)}>Preview next page</Button> : null}
        </div>
      </ResultTable>
    </OpSection>
  );
}

function QueueFailures({ client }: { client: OperationsClient }) {
  const page = useOperationPage<QueueFailure>();
  const action = useOperation<FailureRetryResult>();
  const [selected, setSelected] = useState<string[]>([]);
  const busy = page.busy || action.busy;
  const load = (more = false) => {
    if (!more) setSelected([]);
    return page.load((signal) => client.request(operationQuery("/operations/failures", { cursor: more ? (page.value?.nextCursor ?? undefined) : undefined }), { signal }), more);
  };
  return (
    <OpSection copy="Choose up to 20 loaded index or webhook failures to retry. Unavailable or changed items are reported individually.">
      <Button variant="outline" disabled={busy} onClick={() => void load()}>Load failures</Button>
      <ResultTable
        action={page} rows={page.value?.results ?? []} busy={busy} label="Queue failures" rowKey={(r) => r.id} selected={selected} onMore={() => void load(true)}
        onSelect={(id, checked) => setSelected(toggleOperationSelection(selected, id, checked, 20))}
        columns={[["Kind / path", (r) => `${r.kind} · ${r.path ?? r.id}`], ["Failed (UTC)", (r) => operationTime(r.createdAt)], ["Error", (r) => r.lastError]]}
      >
        <Button disabled={busy || !selected.length} onClick={() => void action.write(() => client.request("/operations/failures/retry", { method: "POST", body: { ids: selectedOperationIds(selected, 20) }, mutation: true }), () => setSelected([]))}>Retry {selected.length} selected failures</Button>
      </ResultTable>
      <ResultTable action={action} rows={action.value?.results ?? []} label="Retry outcomes" rowKey={(r) => r.id} columns={[["Item", (r) => r.id], ["Result", (r) => r.status]]} />
    </OpSection>
  );
}

export const OperationsIndexing = ({ client }: { client: OperationsClient }) => (
  <div className="space-y-4">
    <PanelDisclosure title="Search indexing policy"><SearchPolicy client={client} /></PanelDisclosure>
    <PanelDisclosure title="Inspect index coverage"><IndexDiagnostics client={client} /></PanelDisclosure>
    <PanelDisclosure title="Preview and apply scoped reindex" id="operations-reindex"><Reindex client={client} /></PanelDisclosure>
    <PanelDisclosure title="Retry queue failures"><QueueFailures client={client} /></PanelDisclosure>
  </div>
);

export function OperationsBackground({ client }: { client: OperationsClient }) {
  const maintenance = useOperation<MaintenanceStatusResult>();
  const [indexingPaused, setIndexing] = useState(false);
  const [webhooksPaused, setWebhooks] = useState(false);
  const m = maintenance.value;
  return (
    <div className="space-y-6">
      <PolicyForm<BackgroundPolicyResult>
        title="Pause background dispatch" copy="Pause indexing or webhook dispatch without deleting queued work. Retention maintenance continues. Load the current policy before changing it."
        loadLabel="Load background policy" saveLabel="Save dispatch policy" client={client} path="/operations/background"
        onLoad={(v) => { setIndexing(v.indexingPaused); setWebhooks(v.webhooksPaused); }}
        buildBody={() => ({ indexingPaused, webhooksPaused })}
        status={(v) => <p role="status" className="text-sm text-muted-foreground">Saved state: indexing {v.indexingPaused ? "paused" : "running"}; webhooks {v.webhooksPaused ? "paused" : "running"}. Maintenance continues.</p>}
      >
        {(_, busy) => (
          <fieldset className="grid gap-3 sm:grid-cols-2" disabled={busy}>
            <legend className="sr-only">Background dispatch settings</legend>
            <CheckField label="Pause indexing dispatch" checked={indexingPaused} onChange={setIndexing} />
            <CheckField label="Pause webhook dispatch" checked={webhooksPaused} onChange={setWebhooks} />
          </fieldset>
        )}
      </PolicyForm>
      <OpSection border title="Maintenance progress" copy="This is a bounded view of queued work, not a global backlog total. Counts are lower bounds; no billing or CPU estimate is inferred.">
        <Button variant="outline" disabled={maintenance.busy} onClick={() => void maintenance.read((signal) => client.request("/operations/maintenance", { signal }))}>Load maintenance status</Button>
        <OperationFeedback action={maintenance} />
        {m ? (
          <>
            <p className="text-xs text-muted-foreground">Snapshot at {operationTime(m.generatedAt)}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              {(["indexing", "webhooks"] as const).map((kind) => (
                <article key={kind} className="rounded-xl border p-4">
                  <h4 className="font-semibold capitalize">{kind}</h4>
                  <p className="mt-2">At least {m[kind].pendingAtLeast} pending · at least {m[kind].dueAtLeast} due</p>
                  <p className="mt-2 text-xs text-muted-foreground">{m[kind].hasMore ? "Additional queued candidates exist." : "No additional candidates in this bounded snapshot."} Next due: {operationTime(m[kind].nextDueAt)}</p>
                </article>
              ))}
            </div>
            <StatList dtClass="text-muted-foreground" items={[
              ["Last dispatch (UTC)", operationTime(m.progress?.lastDispatchAt)],
              ["Last health evaluation (UTC)", operationTime(m.progress?.lastHealthAt)],
              ["Health due (UTC)", operationTime(m.health?.dueAt)],
              ["Per-turn limits", `${m.turnLimits.backgroundCandidates} background candidates · ${m.turnLimits.healthOwners} health owners`],
            ]} />
            <p className="section-copy">{m.continuation}</p>
          </>
        ) : null}
      </OpSection>
    </div>
  );
}

export function OperationsUploads({ client }: { client: OperationsClient }) {
  const page = useOperationPage<UploadReservation, UploadInventoryResult>();
  const action = useReviewedOperation<{ ids: string[] }, AbandonUploadsResult>();
  const [filters, setFilters] = useState({ path: "/", status: "active", tokenId: "", before: "" });
  const [selected, setSelected] = useState<string[]>([]);
  const busy = page.busy || action.busy;
  const scope = JSON.stringify([client.namespace, filters, selected]);
  const setFilter = (key: keyof typeof filters, value: string) => { setFilters((f) => ({ ...f, [key]: value })); page.clear(); action.clear(); setSelected([]); };
  const load = async (more = false) => {
    action.clear();
    setSelected([]);
    await page.load((signal) => {
      const time = filters.before ? Date.parse(filters.before + "T00:00:00Z") : undefined;
      if (time !== undefined && !Number.isFinite(time)) throw new Error("Choose a valid before date in UTC.");
      return client.request("/operations/uploads", { method: "POST", body: { path: filters.path, status: filters.status, tokenId: filters.tokenId || undefined, before: time, cursor: more ? (page.value?.nextCursor ?? undefined) : undefined }, signal });
    }, more);
  };
  return (
    <OpSection copy="Inspect reservations within a folder, then select up to 20 to preview abandonment. Filters apply inside 50-candidate pages, so continue after an empty page when a cursor is available. Abandoning a reservation never refunds the daily upload budget.">
      <ActionForm className="grid gap-3 sm:grid-cols-2" submitLabel="Inspect upload reservations" disabled={busy} onSubmit={() => void load()}>
        <Field label="Upload folder" required value={filters.path} maxLength={4096} disabled={busy} onChange={(e) => setFilter("path", e.target.value)} />
        <SelectField label="Reservation status" value={filters.status} disabled={busy} onChange={(v) => setFilter("status", v)} options={["active", "pending", "completing", "expired", "committed"]} />
        <Field label="Token ID (optional)" value={filters.tokenId} maxLength={128} disabled={busy} onChange={(e) => setFilter("tokenId", e.target.value)} />
        <Field label="Created before date (UTC, optional)" type="date" value={filters.before} disabled={busy} onChange={(e) => setFilter("before", e.target.value)} />
      </ActionForm>
      <ResultTable
        action={page} rows={page.value?.results ?? []} busy={busy} label="Upload reservations" rowKey={(r) => r.id} selected={selected} onMore={() => void load(true)}
        onSelect={(id, checked) => { setSelected(toggleOperationSelection(selected, id, checked, 20)); action.clear(); }}
        status={(p) => <p role="status" className="text-xs text-muted-foreground">{p.inspected} candidates inspected in the latest page · {p.results.length} matches loaded · {selected.length}/20 selected</p>}
        columns={[
          ["Path / status", (r) => <>{r.path}<br /><span className="text-muted-foreground">{r.status} · {r.multipart ? "Multipart" : "Direct"}</span></>],
          ["Size / reserved", (r) => `${formatBytes(r.size)} / ${formatBytes(r.reservedBytes)}`],
          ["Uploaded", (r) => r.uploadedBytes === null ? "Not measured for direct upload" : formatBytes(r.uploadedBytes)],
          ["Created / expires (UTC)", (r) => <>{operationTime(r.createdAt)}<br />{operationTime(r.expiresAt)}</>],
          ["Token", (r) => r.tokenId ?? "Web session"],
        ]}
      />
      <ReviewedBatch
        client={client} action={action} scope={scope} selected={selected} max={20} busy={busy} showPreview={Boolean(page.value)}
        endpoint="/operations/uploads/abandon" previewLabel="Preview abandonment" applyLabel="Abandon eligible reviewed reservations"
        eligibleIds={(v) => v.results.filter((r) => r.status === "would-abandon").map((r) => r.id)}
        outcomeLabel="Abandonment outcomes" outcomes={action.value?.results ?? []} outcomeKey={(r) => r.id}
        header={(v) => <h3 className="font-semibold">{v.dryRun ? "Abandonment preview" : "Abandonment outcomes"}</h3>}
        note={<p className="text-sm text-muted-foreground">Daily upload budget is not refunded. Changed or ineligible reservations are reported individually.</p>}
        outcomeColumns={[["Reservation", (r) => r.path ?? r.id], ["Outcome", (r) => r.status], ["Cleanup after (UTC)", (r) => operationTime(r.cleanupAfter)]]}
      />
    </OpSection>
  );
}

export const BudgetTokenPage = ({ page, selected, busy, choose, select, next }: {
  page: BudgetTokensResult; selected: string[]; busy: boolean;
  choose: (id: string) => void; select: (token: BudgetTokenSummary, checked: boolean) => void; next: () => void;
}) => (
  <div className="space-y-3">
    <p role="status" className="text-sm text-muted-foreground">{page.results.length} tokens on this page · {selected.length}/20 selected for batch editing across pages.</p>
    {page.results.length ? (
      <OperationTable
        label="Agent token budgets" rows={page.results} rowKey={(r) => r.id} disabled={busy} selected={selected}
        onSelect={(id, checked) => { const token = page.results.find((r) => r.id === id); if (token) select(token, checked); }}
        columns={[
          ["Agent / path", (r) => <>{r.label}<br /><span className="text-muted-foreground">{r.pathPrefix}</span></>],
          ["Budget state", (r) => r.paused ? "Budget paused" : "Budget enabled"],
          ["Limits", (r) => <>Storage: {formatBytes(r.storageLimit, { nullLabel: "Unlimited" })}<br />Daily uploads: {formatBytes(r.uploadLimit, { nullLabel: "Unlimited" })}<br />Daily operations: {r.operationLimit ?? "Unlimited"}</>],
          ["History & planning", (r) => <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={`Use ${r.label} (${r.id}) for history and planning`} onClick={() => choose(r.id)}>Use token</Button>],
        ]}
      />
    ) : <p role="status" className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No non-revoked agent tokens in this page. {page.nextCursor ? "A next page is available." : "Reload to check for new tokens."}</p>}
    {page.nextCursor ? <Button variant="outline" disabled={busy} onClick={next}>Load next token page</Button> : null}
  </div>
);

const BUDGET_LIMIT_FIELDS = [["storage", "storage limit (bytes)"], ["uploads", "daily upload limit (bytes)"], ["operations", "daily operation limit"]] as const;

function BudgetControls({ client }: { client: OperationsClient }) {
  const listing = useOperation<BudgetTokensResult>();
  const history = useOperation<BudgetHistoryResult>();
  const preflight = useOperation<BudgetPreflightResult>();
  const batch = useOperation<BudgetBatchResult>();
  const [form, setForm] = useState({ tokenId: "", days: "30", operations: "1", uploads: "0", storage: "0" });
  const [pageCursor, setPageCursor] = useState<string | undefined>();
  const [editor, edit] = useReducer(budgetEditor, { drafts: [], reviewed: false });
  const { drafts, reviewed } = editor;
  const p = preflight.value;
  const busy = listing.busy || history.busy || preflight.busy || batch.busy;
  const setField = (k: keyof typeof form, v: string, clear?: () => void) => { setForm((f) => ({ ...f, [k]: v })); clear?.(); };
  const selectToken = (tokenId: string) => { setForm((f) => ({ ...f, tokenId })); history.clear(); preflight.clear(); };
  const editDraft = (id: string, values: Partial<Pick<BudgetDraft, "paused" | "storage" | "uploads" | "operations">>) => { edit({ type: "edit", id, values }); batch.clear(); };
  const loadTokens = (cursor?: string) => { edit({ type: "invalidate" }); batch.clear(); listing.clear(); setPageCursor(cursor); return listing.read((signal) => readBudgetTokenPage(client, signal, cursor)); };
  return (
    <div className="space-y-5">
      <p className="section-copy">Inspect UTC usage history, estimate agent-budget headroom, or edit up to 20 budgets together. Blank limits mean unlimited; zero means no allowance. The preflight is advisory and does not reserve capacity.</p>
      <p className="text-xs text-muted-foreground">Enter a known token ID below without loading a list, or load one metadata page of up to 50 non-revoked tokens. Expired tokens can appear for management and history; budget state is not credential validity. Select checkboxes for batch editing, or use a token for history and planning.</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={() => void loadTokens()}>Load first token page</Button>
        {pageCursor ? <Button variant="ghost" disabled={busy} onClick={() => void loadTokens(pageCursor)}>Reload current token page</Button> : null}
      </div>
      <OperationFeedback action={listing} />
      {listing.value ? <BudgetTokenPage page={listing.value} selected={drafts.map((r) => r.id)} busy={busy} choose={selectToken} select={(token, selected) => { edit({ type: "select", token, selected }); batch.clear(); }} next={() => { if (listing.value?.nextCursor) void loadTokens(listing.value.nextCursor); }} /> : null}
      <div className="grid gap-3 sm:grid-cols-2"><Field label="Agent token ID" value={form.tokenId} maxLength={128} disabled={busy} placeholder="tok_…" onChange={(e) => selectToken(e.target.value)} /></div>
      <PanelDisclosure title="Daily usage history">
        <section className="space-y-4">
          <ActionForm submitLabel="Load usage history" disabled={busy || !form.tokenId} onSubmit={() => void history.read((signal) => client.request(operationQuery("/operations/budgets/history", { tokenId: form.tokenId, days: operationInteger(form.days, "History days", 1, 90) }), { signal }))}>
            <Field label="History days (UTC)" type="number" min={1} max={90} required value={form.days} disabled={busy} onChange={(e) => setField("days", e.target.value, history.clear)} />
          </ActionForm>
          <ResultTable
            action={history} rows={history.value?.results ?? []} label="Budget history" rowKey={(r) => r.day}
            status={(h) => <p role="status" className="text-sm">{h.token.label} · {h.from} through {h.through} UTC · {h.retentionDays}-day retention</p>}
            columns={[["Day (UTC)", (r) => r.day], ["Operations", (r) => r.operations], ["Uploaded / reserved bytes", (r) => formatBytes(r.uploadBytes)]]}
          />
        </section>
      </PanelDisclosure>
      <PanelDisclosure title="Check planned work against a budget">
        <section className="space-y-4">
          <ActionForm className="grid gap-3 sm:grid-cols-3" submitLabel="Check advisory budget" disabled={busy || !form.tokenId} onSubmit={() => void preflight.read((signal) => client.request("/operations/budgets/preflight", { method: "POST", signal, body: { tokenId: form.tokenId, operations: operationInteger(form.operations, "Planned operations"), uploadBytes: operationInteger(form.uploads, "Planned upload bytes"), storageBytes: operationInteger(form.storage, "Planned storage bytes") } }))}>
            {([["operations", "Planned operations"], ["uploads", "Planned upload bytes"], ["storage", "Planned added storage bytes"]] as const).map(([key, label]) => (
              <Field key={key} label={label} type="number" min={0} required value={form[key]} disabled={busy} onChange={(e) => setField(key, e.target.value, preflight.clear)} />
            ))}
          </ActionForm>
          <OperationFeedback action={preflight} />
          {p ? (
            <div className="space-y-3 rounded-xl border p-4">
              <h3 className="font-semibold">{p.allowedByAgentBudget ? "Within the current agent budget" : "Agent budget blocks this plan"}</h3>
              <p className="section-copy">Advisory only; no reservation or guaranteed execution. {p.constraints}</p>
              {p.blockers.length ? <ul className="list-inside list-disc text-sm">{p.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul> : null}
              <StatList className="grid gap-3 text-sm sm:grid-cols-3" items={[
                ["Operations remaining", p.remaining.operations ?? "Unlimited"],
                ["Upload allowance remaining", formatBytes(p.remaining.uploadBytes, { nullLabel: "Unlimited" })],
                ["Storage allowance remaining", formatBytes(p.remaining.storageBytes, { nullLabel: "Unlimited" })],
              ]} />
              <p className="text-xs text-muted-foreground">Used: {p.used.operations} operations · {formatBytes(p.used.uploadBytes)} uploads · {formatBytes(p.used.storageBytes)} storage · {formatBytes(p.used.reservedBytes)} reserved. Daily reset: {p.resetsAt}.</p>
            </div>
          ) : null}
        </section>
      </PanelDisclosure>
      <PanelDisclosure title="Edit several agent budgets">
        <OpSection copy="Select up to 20 tokens from the pages above, review each limit, then save the batch. Drafts keep your selected limits and edits across pages. To replace a draft with freshly loaded limits, remove it and select that token again. Loading any page requires a new review. Blank is unlimited and 0 is zero. Pausing does not remove existing files.">
          {!drafts.length ? <p className="text-sm text-muted-foreground">Load a token page above and select budgets to edit.</p> : (
            <ActionForm className="space-y-4" submitLabel="Save reviewed budget batch" disabled={busy || !reviewed} onSubmit={() => void batch.write(() => { const updates = reviewedBudgetUpdates(editor); edit({ type: "invalidate" }); return client.request("/operations/budgets/batch", { method: "PUT", body: { updates }, mutation: true }); })}>
              {drafts.map((row) => (
                <fieldset key={row.id} className="grid gap-3 rounded-xl border p-4 sm:grid-cols-3" disabled={busy}>
                  <legend className="px-2 font-medium">{row.label}</legend>
                  <p className="break-words text-xs text-muted-foreground sm:col-span-3">{row.id} · {row.pathPrefix}</p>
                  {BUDGET_LIMIT_FIELDS.map(([field, suffix]) => <Field key={field} label={`${row.label} ${suffix}`} type="number" min={0} placeholder="Unlimited" value={row[field]} onChange={(e) => editDraft(row.id, { [field]: e.target.value })} />)}
                  <CheckField label={`Pause ${row.label}`} checked={row.paused} onChange={(paused) => editDraft(row.id, { paused })} />
                  <Button type="button" variant="ghost" aria-label={`Remove ${row.label} from batch`} onClick={() => { edit({ type: "remove", id: row.id }); batch.clear(); }}>Remove from batch</Button>
                </fieldset>
              ))}
              <CheckField label={`I reviewed these ${drafts.length} budget changes, including unlimited and zero limits.`} checked={reviewed} disabled={busy} onChange={(v) => edit({ type: "review", reviewed: v })} />
            </ActionForm>
          )}
          <OperationFeedback action={batch} />
          {batch.value ? <p role="status">Server updated {batch.value.updated.length} budgets: {batch.value.updated.join(", ")}. Reload the token page to inspect the saved values; retained drafts remain your local edits.</p> : null}
        </OpSection>
      </PanelDisclosure>
    </div>
  );
}

export const OperationsBudgets = ({ client }: { client: OperationsClient }) => <BudgetControls key={JSON.stringify(client.namespace)} client={client} />;

function RetentionReferences({ client }: { client: OperationsClient }) {
  const [path, setPath] = useState("");
  const page = useOperationPage<RetentionReference, RetentionReferencesResult>();
  const load = (more = false) => page.load((signal) => client.request("/operations/retention/references", { method: "POST", body: { path, cursor: more ? (page.value?.nextCursor ?? undefined) : undefined }, signal }), more);
  return (
    <OpSection copy="Inspect references keeping a live file's object retained. Multiple kinds can refer to the same object; this view exposes references, never storage object keys.">
      <ActionForm submitLabel="Inspect retention references" disabled={page.busy} onSubmit={() => void load()}>
        <Field label="Live file path" required maxLength={4096} value={path} placeholder="/outputs/report.json" disabled={page.busy} onChange={(e) => { setPath(e.target.value); page.clear(); }} />
      </ActionForm>
      <ResultTable
        action={page} rows={page.value?.results ?? []} label="Retention references" rowKey={(r) => r.kind + ":" + r.referenceId} onMore={() => void load(true)}
        status={(p) => <p role="status" className="text-sm">{p.path} · ETag {p.etag ?? "unavailable"} · observed {operationTime(p.generatedAt)}</p>}
        columns={[["Kind", (r) => r.kind], ["Reference", (r) => r.name], ["Reference ID", (r) => r.referenceId], ["Expires (UTC)", (r) => r.expiresAt === null ? "No expiry" : operationTime(r.expiresAt)]]}
      />
    </OpSection>
  );
}

function RetentionExpiry({ client }: { client: OperationsClient }) {
  const [days, setDays] = useState("30");
  const page = useOperationPage<RetentionExpiryResult["results"][number], RetentionExpiryResult>();
  const pins = useMemo(() => page.value?.results.map((r, i) => ({ ...r, localKey: String(i) })) ?? [], [page.value?.results]);
  const load = (more = false) => page.load((signal) => client.request(operationQuery("/operations/retention/expiring", { days: operationInteger(days, "Expiry days", 1, 90), cursor: more ? (page.value?.nextCursor ?? undefined) : undefined }), { signal }), more);
  return (
    <OpSection copy="Each row represents an object pin. Expiration removes that reference; live files or other pins may retain the bytes. These are not guaranteed freed bytes.">
      <ActionForm submitLabel="Inspect expiring pins" disabled={page.busy} onSubmit={() => void load()}>
        <Field label="Pins expiring within days" type="number" min={1} max={90} value={days} required disabled={page.busy} onChange={(e) => { setDays(e.target.value); page.clear(); }} />
      </ActionForm>
      <ResultTable
        action={page} label="Expiring object pins" rows={pins} rowKey={(r) => r.localKey} onMore={() => void load(true)}
        status={(p) => <p className="text-xs text-muted-foreground">{operationTime(p.from)} through {operationTime(p.through)}. {p.semantics}</p>}
        columns={[["Name / kind", (r) => `${r.name} · ${r.kind}`], ["Reference", (r) => r.referenceId], ["Expires (UTC)", (r) => operationTime(r.expiresAt)], ["Referenced bytes", (r) => formatBytes(r.bytes, { nullLabel: "Unknown" })]]}
      />
    </OpSection>
  );
}

function DeliveryCleanup({ client }: { client: OperationsClient }) {
  const hooks = useOperation<{ webhooks: { id: string; url: string; path_prefix: string }[] }>();
  const deliveries = useOperation<{ deliveries: Delivery[] }>();
  const action = useReviewedOperation<{ ids: string[] }, WebhookCleanupResult>();
  const [hook, setHook] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const scope = JSON.stringify([client.namespace, hook, selected]);
  const busy = hooks.busy || deliveries.busy || action.busy;
  const terminal = deliveries.value?.deliveries.filter((r) => r.status === "delivered" || r.status === "failed") ?? [];
  const outcomes = action.value ? selected.map((id) => ({
    id,
    outcome: action.value!.dryRun
      ? (action.value!.eligible.some((r) => r.id === id) ? "Eligible in preview" : "Not eligible in preview")
      : (action.value!.deleted.includes(id) ? "Deleted" : "Not deleted; may have changed or become unavailable"),
  })) : [];
  return (
    <OpSection copy="Load a webhook's most recent 100 deliveries, then select up to 50 terminal deliveries. Pending and sending deliveries cannot be selected. Removing failed terminal history prevents retrying those deliveries.">
      <Button variant="outline" disabled={busy} onClick={() => void hooks.read((signal) => client.request("/webhooks", { signal }))}>Load webhook endpoints</Button>
      <OperationFeedback action={hooks} />
      {hooks.value ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField label="Webhook endpoint" ariaLabel="Webhook endpoint for cleanup" value={hook} disabled={busy} onChange={(v) => { setHook(v); deliveries.clear(); action.clear(); setSelected([]); }} options={[["", "Choose an endpoint"], ...hooks.value.webhooks.map((r) => [r.id, `${r.url} · ${r.path_prefix}`] as const)]} />
          <Button variant="outline" disabled={busy || !hook} onClick={() => { action.clear(); setSelected([]); void deliveries.read((signal) => client.request("/webhooks/" + encodeURIComponent(hook) + "/deliveries", { signal })); }}>Load terminal delivery history</Button>
        </div>
      ) : null}
      <ResultTable
        action={deliveries} busy={busy} label="Terminal webhook deliveries" rows={terminal} rowKey={(r) => r.id} selected={selected}
        onSelect={(id, checked) => { setSelected(toggleOperationSelection(selected, id, checked, 50)); action.clear(); }}
        status={(d) => <p className="text-xs text-muted-foreground">{terminal.length} terminal deliveries among {d.deliveries.length} loaded records · {selected.length}/50 selected</p>}
        columns={[["Delivery", (r) => r.id], ["State / attempts", (r) => `${r.status} · ${r.attempts}`], ["Created (UTC)", (r) => operationTime(r.created_at)], ["Last error", (r) => r.last_error ?? "—"]]}
      />
      <ReviewedBatch
        client={client} action={action} scope={scope} selected={selected} max={50} busy={busy} showPreview={Boolean(deliveries.value)}
        endpoint="/operations/webhooks/cleanup" previewLabel="Preview terminal delivery cleanup" applyLabel="Delete eligible reviewed deliveries"
        eligibleIds={(v) => v.eligible.map((r) => r.id)} outcomeLabel="Delivery cleanup outcomes" outcomes={outcomes} outcomeKey={(r) => r.id}
        outcomeColumns={[["Delivery", (r) => r.id], ["Outcome", (r) => r.outcome]]}
        header={(v) => <p role="status">{v.dryRun ? `${v.eligible.length} terminal deliveries eligible; ${formatBytes(v.payloadBytes)} of payload text in this preview.` : `${v.deleted.length} delivery records deleted.`} {v.note}</p>}
      />
    </OpSection>
  );
}

export const OperationsRetention = ({ client }: { client: OperationsClient }) => (
  <div className="space-y-4">
    <PanelDisclosure title="Why is a file retained?"><RetentionReferences client={client} /></PanelDisclosure>
    <PanelDisclosure title="Upcoming pin expiration"><RetentionExpiry client={client} /></PanelDisclosure>
    <PanelDisclosure title="Clean up terminal webhook delivery history"><DeliveryCleanup client={client} /></PanelDisclosure>
  </div>
);

function AlertControls({ alert, busy, update }: { alert: OperationAlert; busy: boolean; update: AttentionUpdate }) {
  const [note, setNote] = useState(alert.note ?? "");
  const [minutes, setMinutes] = useState("60");
  useEffect(() => { setNote(alert.note ?? ""); }, [alert.note, alert.acknowledgedAt]);
  return (
    <article className="space-y-3 rounded-xl border p-4">
      <h4 className="font-medium break-words">{alert.message}</h4>
      <p className="text-xs text-muted-foreground">
        {alert.resolved_at ? "Resolved" : "Unresolved"} · {alert.visible === 0 ? "Hidden by snooze" : "Visible"} · {alert.acknowledgedAt ? `Acknowledged ${operationTime(alert.acknowledgedAt)} by ${alert.acknowledgedBy ?? "unknown actor"}` : "Not acknowledged"}{alert.snoozedUntil ? ` · Snoozed until ${operationTime(alert.snoozedUntil)}` : ""}
      </p>
      <label className="grid gap-2 text-sm">Acknowledgement note<Textarea rows={2} maxLength={500} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={() => void update(alert, "acknowledge", "PUT", () => ({ note }))}>{alert.acknowledgedAt ? "Update acknowledgement" : "Acknowledge alert"}</Button>
        {alert.acknowledgedAt ? <Button variant="ghost" disabled={busy} onClick={() => void update(alert, "acknowledge", "DELETE", () => undefined)}>Clear acknowledgement</Button> : null}
      </div>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void update(alert, "snooze", "PUT", () => ({ minutes: operationInteger(minutes, "Snooze minutes", 1, 10080) })); }}>
        <Field label="Snooze minutes" type="number" min={1} max={10080} value={minutes} required disabled={busy} onChange={(e) => setMinutes(e.target.value)} />
        <Button variant="outline" disabled={busy}>Snooze alert</Button>
        {alert.snoozedUntil ? <Button type="button" variant="ghost" disabled={busy} onClick={() => void update(alert, "snooze", "PUT", () => ({ minutes: 0 }))}>Unsnooze alert</Button> : null}
      </form>
    </article>
  );
}

export function OperationsObservability({ client, alerts, refresh }: { client: OperationsClient; alerts: OperationAlert[]; refresh: () => Promise<void> }) {
  const attention = useOperation<{ id: string; message: string; refreshError: string }>();
  const metrics = useOperation<OperationMetricsResult>();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [query, setQuery] = useState({ hours: "24", bucket: "60", route: "" });
  const [showAll, setShowAll] = useState(true);
  const setQ = (k: keyof typeof query, v: string) => { setQuery((q) => ({ ...q, [k]: v })); metrics.clear(); };
  const update: AttentionUpdate = async (alert, path, method, body) => {
    await attention.write(async () => {
      attention.setValue(null);
      setPendingId(alert.id);
      await client.request<AlertAcknowledgementResult | AlertSnoozeResult>("/operations/alerts/" + encodeURIComponent(alert.id) + "/" + path, { method, body: body(), mutation: true });
      let refreshError = "";
      try { await refresh(); } catch (error) { refreshError = "The alert action completed, but health refresh failed: " + (error instanceof Error ? error.message : "Refresh health to inspect the result."); }
      return { id: alert.id, message: alert.message, refreshError };
    });
  };
  const shown = alerts.filter((a) => showAll || (attention.writing && a.id === pendingId) || (!a.resolved_at && a.visible !== 0 && !a.acknowledgedAt));
  return (
    <div className="space-y-6">
      <OpSection title="Request history" copy="Inspect up to seven days of request counts, errors, rejections and elapsed request latency. Average milliseconds are not CPU time. Limit the view to 168 buckets.">
        <ActionForm className="grid gap-3 sm:grid-cols-3" submitLabel="Load request history" disabled={metrics.busy} onSubmit={() => void metrics.read((signal) => client.request(operationQuery("/operations/metrics", { ...metricWindow(query.hours, query.bucket), route: query.route || undefined }), { signal }))}>
          <Field label="Metrics hours" type="number" min={1} max={168} required value={query.hours} disabled={metrics.busy} onChange={(e) => setQ("hours", e.target.value)} />
          <SelectField label="Bucket size" ariaLabel="Metrics bucket minutes" value={query.bucket} disabled={metrics.busy} onChange={(v) => setQ("bucket", v)} options={[["5", "5 minutes"], ["15", "15 minutes"], ["60", "60 minutes"]]} />
          <SelectField label="Route" ariaLabel="Metrics route" value={query.route} disabled={metrics.busy} onChange={(v) => setQ("route", v)} options={[["", "All routes"], "api", "mcp", "search", "upload", "download"]} />
        </ActionForm>
        <ResultTable
          action={metrics} rows={metrics.value?.results ?? []} label="Request metric buckets" rowKey={(r) => String(r.at)}
          status={(m) => <p className="text-xs text-muted-foreground">{operationTime(m.from)} through {operationTime(m.through)} · {m.retentionDays}-day retention</p>}
          columns={[["Bucket start (UTC)", (r) => operationTime(r.at)], ["Requests", (r) => r.requests], ["Errors", (r) => r.errors], ["Rejected", (r) => r.rejections], ["Average elapsed latency", (r) => r.averageMs === null ? "No requests" : `${r.averageMs} ms`]]}
        />
      </OpSection>
      <OpSection border title="Alert attention" copy="Acknowledgement records who is handling an alert; snoozing changes its visibility. Neither resolves the underlying condition nor stops evaluation. This list comes from the existing health snapshot.">
        <CheckField label="Include snoozed, acknowledged, and resolved alerts" checked={showAll} onChange={setShowAll} />
        <OperationFeedback action={attention} />
        {attention.writing ? <p role="status" className="text-sm">Updating alert {pendingId}. Pending controls stay visible until completion.</p> : null}
        {attention.value ? <p role="status" className="text-sm">Alert attention updated for {attention.value.message} ({attention.value.id}). Live evaluation continues.</p> : null}
        {attention.value?.refreshError ? <p role="alert" className="text-sm text-destructive">{attention.value.refreshError}</p> : null}
        {shown.length ? shown.slice(0, 50).map((alert) => (
          <PanelDisclosure key={alert.id} title={alert.message} titleClass="break-words" description={`${alert.resolved_at ? "Resolved" : "Unresolved"} · ${alert.visible === 0 ? "Snoozed" : "Visible"} · ${alert.acknowledgedAt ? "Acknowledged" : "Not acknowledged"}`}>
            <AlertControls alert={alert} busy={attention.busy} update={update} />
          </PanelDisclosure>
        )) : <p role="status" className="text-sm text-muted-foreground">No alerts match this view. Use Refresh health to update the snapshot.</p>}
      </OpSection>
    </div>
  );
}

const CONTROL_SECTIONS = [
  ["indexing", "Search & indexing", "Set content policy, inspect coverage, preview reindex work and retry failures.", OperationsIndexing],
  ["background", "Background dispatch & maintenance", "Pause dispatch and inspect bounded queue progress.", OperationsBackground],
  ["uploads", "Upload reservations", "Review incomplete uploads and abandon selected reservations safely.", OperationsUploads],
  ["budgets", "Budget planning & batch edits", "Inspect daily usage, check a proposed workload and edit selected limits.", OperationsBudgets],
  ["retention", "Retention & delivery history", "Understand retained objects and preview terminal delivery cleanup.", OperationsRetention],
] as const;

export function OperationsControls({ alerts, refreshHealth }: { alerts: OperationAlert[]; refreshHealth: () => Promise<void> }) {
  const connection = useOperation<OperationsClient>();
  const [invalid, setInvalid] = useState(false);
  const client = invalid ? null : connection.value;
  return (
    <section className="space-y-4" aria-label="Resource controls">
      <p className="section-copy">Load the workspace identity once, then open the task you need. Views refresh only when requested. Actual changes recheck the account and workspace before applying.</p>
      <div className="flex flex-wrap items-center gap-3">
        {!client
          ? <Button variant="outline" disabled={connection.busy} onClick={() => { setInvalid(false); connection.clear(); void connection.read((signal) => connectOperations(signal, () => setInvalid(true))); }}>Connect workspace controls</Button>
          : <p role="status" className="text-xs text-muted-foreground">Bound to {client.namespace.workspace === "personal" ? "your personal workspace" : client.namespace.workspace}.</p>}
      </div>
      <OperationFeedback action={connection} />
      {invalid ? <p role="alert" className="text-sm text-destructive">Account or workspace changed. Reconnect controls and review the selected scope again.</p> : null}
      {client ? (
        <div key={client.namespace.actor + ":" + client.namespace.workspace} className="space-y-4">
          {CONTROL_SECTIONS.map(([id, title, description, Panel]) => (
            <PanelDisclosure key={id} id={"operations-" + id} title={title} description={description}><Panel client={client} /></PanelDisclosure>
          ))}
          <PanelDisclosure title="Request metrics & alert attention" description="Inspect elapsed latency, acknowledge alerts, and manage snoozes."><OperationsObservability client={client} alerts={alerts} refresh={refreshHealth} /></PanelDisclosure>
        </div>
      ) : <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Connect to enable on-demand resource controls. Owner/manage authorization is checked by the service.</p>}
    </section>
  );
}
