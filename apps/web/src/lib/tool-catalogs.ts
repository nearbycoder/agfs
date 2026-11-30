/** Metadata-only catalogs: navigation must not pull workbench processing code. */
export const agentTools = [
  { id: "context-pack", label: "Context pack builder", group: "Prepare", description: "Bundle workspace files with instructions and an estimated token budget." },
  { id: "context-chunker", label: "Context chunker", group: "Prepare", description: "Split long context into numbered chunks with line ranges and overlap." },
  { id: "prompt-variables", label: "Prompt variable renderer", group: "Prepare", description: "Fill named prompt variables and catch missing inputs before a run." },
  { id: "json-merge-patch", label: "JSON merge patch", group: "Data", description: "Apply RFC 7396 patches to a preview without changing the source." },
  { id: "json-redactor", label: "JSON Pointer redaction", group: "Prepare", description: "Remove selected sensitive values from the output you give an agent." },
  { id: "json-shape", label: "JSON shape profiler", group: "Inspect", description: "Inventory field paths, observed types, and occurrence counts." },
  { id: "json-records", label: "JSON record selector", group: "Data", description: "Select array records by a nested value, substring, or field presence." },
  { id: "array-jsonl", label: "JSON array to JSONL", group: "Data", description: "Prepare one exact JSON value per line for batch agent inputs." },
  { id: "jsonl-array", label: "JSONL to JSON array", group: "Data", description: "Collect agent logs into one array with line-specific validation." },
  { id: "csv-project", label: "CSV column projection", group: "Data", description: "Choose and reorder only the columns your agent needs." },
  { id: "csv-join", label: "CSV keyed join", group: "Data", description: "Enrich records with an inner or left join on a unique lookup key." },
  { id: "csv-markdown", label: "CSV to Markdown table", group: "Prepare", description: "Turn tabular results into an escaped, readable handoff table." },
  { id: "line-sets", label: "Line set comparison", group: "Inspect", description: "Find shared, missing, or combined items in two artifact lists." },
  { id: "path-scope", label: "Path scope tester", group: "Inspect", description: "Preview glob matches before planning which artifacts to process." },
  { id: "webhook-verifier", label: "Webhook signature verifier", group: "Verify", description: "Check an AGFS HMAC signature and its five-minute timestamp window locally." },
] as const;
export type AgentToolId = (typeof agentTools)[number]["id"];

export const browserFeatures = [
  { number: 71, id: "record-project", group: "record-preparation", label: "Project JSON fields", description: "Map nested fields into a clean record shape." },
  { number: 72, id: "record-dedupe", group: "record-preparation", label: "Deduplicate JSON records", description: "Keep the first or last record for an exact key." },
  { number: 73, id: "record-group", group: "record-preparation", label: "Group JSON records", description: "Collect records into exact scalar-key buckets." },
  { number: 74, id: "record-sort", group: "record-preparation", label: "Sort JSON records", description: "Order scalar fields without rounding large numbers." },
  { number: 75, id: "record-index", group: "record-preparation", label: "Index JSON records", description: "Create a lookup object from unique string keys." },
  { number: 76, id: "record-patch", group: "record-preparation", label: "Preview JSON Patch", description: "Review sequential add, remove, replace, copy, move, and test operations." },
  { number: 77, id: "record-audit", group: "record-preparation", label: "Audit a record contract", description: "Check required fields and JSON types before a handoff." },
  { number: 78, id: "table-sort", group: "table-preparation", label: "Sort CSV rows", description: "Order text or exact decimal values with stable ties." },
  { number: 79, id: "table-dedupe", group: "table-preparation", label: "Deduplicate CSV rows", description: "Choose composite columns and retain deterministic survivors." },
  { number: 80, id: "table-group", group: "table-preparation", label: "Summarize CSV groups", description: "Count rows and calculate exact decimal sums." },
  { number: 81, id: "table-unpivot", group: "table-preparation", label: "Reshape wide CSV to long", description: "Turn measure columns into portable field/value records." },
  { number: 82, id: "table-append", group: "table-preparation", label: "Append CSV by schema", description: "Combine tables by header name, even when columns are reordered." },
  { number: 83, id: "table-rename", group: "table-preparation", label: "Map CSV headers", description: "Rename headers with collision checks before export." },
  { number: 84, id: "table-reconcile", group: "table-preparation", label: "Reconcile CSV versions", description: "Review added, removed, and changed rows by unique key." },
  { number: 85, id: "document-links", group: "document-preparation", label: "Inventory Markdown links", description: "Review inline link targets without opening or fetching them." },
  { number: 86, id: "document-tasks", group: "document-preparation", label: "Extract Markdown tasks", description: "Collect open and completed tasks with their source locations." },
  { number: 87, id: "document-redact", group: "document-preparation", label: "Redact literal text", description: "Mask configured literals and review replacement counts." },
] as const;
export type BrowserFeatureId = (typeof browserFeatures)[number]["id"];
export type BrowserFeatureGroup = (typeof browserFeatures)[number]["group"];
export const featureGroup = (id: string) => browserFeatures.find((feature) => feature.id === id)?.group;
