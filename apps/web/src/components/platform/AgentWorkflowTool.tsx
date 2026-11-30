import { useState } from "react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { runAgentTool, type AgentOutput as Output } from "~/lib/agent-tools";
import { decodeEditableText } from "~/lib/text-tools";
import type { AgentToolId } from "~/lib/tool-catalogs";
import { AgentOutput } from "./AgentOutput";
import { useAction } from "./shared";
import { AreaField, DELIMITERS, SelectField, TextToolSource } from "./TextTools";

type Option = { key: string; label: string; value: string; choices?: readonly (readonly [string, string])[]; type?: string; hint?: string };
type Spec = { input: string; secondary?: string; hint: string; options?: Option[] };
const opt = (key: string, label: string, value: string, extra?: Partial<Option>): Option => ({ key, label, value, ...extra });
const spec = (input: string, hint: string, rest?: Partial<Spec>): Spec => ({ input, hint, ...rest });
const delimiter = opt("delimiter", "Input delimiter", ",", { choices: DELIMITERS });

const config: Partial<Record<AgentToolId, Spec>> = {
  "context-chunker": spec("Context text", "Whole lines are preserved. Output includes exact line ranges; overlap repeats only whole lines. Chunk sizes count characters, not model tokens.",
    { options: [opt("size", "Maximum characters per chunk", "4000", { type: "number" }), opt("overlap", "Overlap lines", "2", { type: "number" })] }),
  "prompt-variables": spec("Prompt template", "Use {{name}} placeholders. Values are inserted once as literal text. Missing or non-string values stop rendering.", { secondary: "Variables as a JSON object of strings" }),
  "json-merge-patch": spec("Target JSON", "Objects merge recursively, null removes object keys, and arrays or scalars replace their target. Exact numeric values are preserved.", { secondary: "Merge patch JSON" }),
  "json-redactor": spec("Source JSON", "Use /credentials/token or /users/0/email. Escape / as ~1 and ~ as ~0. Missing paths stop redaction. Review the entire output before sharing; only your selected paths are redacted.", { secondary: "JSON Pointers to redact, one per line" }),
  "json-shape": spec("JSON sample", "Shows observed field types and occurrences. Array items share a /* path. This profile describes this sample; it is not a validation schema."),
  "json-records": spec("JSON array", "Use a JSON Pointer relative to each record. Equals compares exact JSON representation, including object key order; contains compares text. An empty pointer selects the entire record.", {
    options: [
      opt("pointer", "Field pointer", "/status"),
      opt("mode", "Condition", "equals", { choices: [["equals", "Equals JSON value"], ["contains", "Contains text"], ["exists", "Field exists"], ["missing", "Field missing"]] }),
      opt("expected", "Expected JSON value or text", '"completed"'),
    ],
  }),
  "array-jsonl": spec("JSON array", "Every array item becomes one line. Exact number literals are retained. Empty arrays produce empty output."),
  "jsonl-array": spec("JSONL records", "Blank lines are skipped; invalid JSON reports its source line. Output is also checked against aggregate nesting and value limits."),
  "csv-project": spec("Source CSV", "Headers must be unique; all rows must have the same width. CSV output protects spreadsheet formula cells with a leading apostrophe.", { secondary: "Column names, one per line in desired order", options: [delimiter] }),
  "csv-join": spec("Left CSV", "Right-side keys must be unique and nonempty. Left joins retain unmatched rows; inner joins omit them. Duplicate column names get a right. prefix. Output protects spreadsheet formulas.",
    { secondary: "Right lookup CSV", options: [delimiter, opt("key", "Shared key column", "id"), opt("mode", "Join type", "left", { choices: [["left", "Left join"], ["inner", "Inner join"]] })] }),
  "csv-markdown": spec("Source CSV", "The first row supplies the headers. Pipes, backslashes, and HTML angle brackets are escaped; multiline cells become one line.", { options: [delimiter] }),
  "line-sets": spec("Left list, one item per line", "Duplicate items collapse. Comparison is case-sensitive and preserves first-seen order. Empty interior lines count as items.", {
    secondary: "Right list, one item per line",
    options: [
      opt("mode", "Set operation", "left-only", { choices: [["left-only", "Only in left"], ["right-only", "Only in right"], ["intersection", "Shared items"], ["union", "All unique items"]] }),
      opt("normalize", "Whitespace", "exact", { choices: [["exact", "Preserve whitespace"], ["trim", "Trim each item"]] }),
    ],
  }),
  "path-scope": spec("Absolute file paths, one per line", "Supports * within one segment, ** across segments, and ? for one character. **/ also matches zero folders. This is a planning aid; AGFS token authorization uses literal folder boundaries, not globs.",
    { options: [opt("pattern", "Glob pattern", "/outputs/**/*.json")] }),
  "webhook-verifier": spec("Exact raw request body", "Paste the original body without reformatting. Secret and body stay in this tab. No network request is made. A valid signature also needs a timestamp within the past five minutes.", {
    options: [opt("secret", "Signing secret", "", { type: "password" }), opt("timestamp", "X-AGFS-Timestamp (Unix seconds)", ""), opt("signature", "X-AGFS-Signature", "", { hint: "v1=… (comma-separated signatures accepted)" })],
  }),
};

export function AgentWorkflowTool({ id }: { id: AgentToolId }) {
  const tool = config[id]!;
  const [input, setInput] = useState(""), [secondary, setSecondary] = useState(""), [result, setResult] = useState<Output | null>(null);
  const [options, setOptions] = useState<Record<string, string>>(() => Object.fromEntries((tool.options ?? []).map((v) => [v.key, v.value])));
  const action = useAction(), change = (set: () => void) => { set(); setResult(null); }, allowFiles = id !== "webhook-verifier";
  return (
    <section className="agent-tool-form" aria-label={id + " workbench"}>
      <p className="section-copy">{tool.hint}</p>
      {allowFiles ? <TextToolSource label="Source" disabled={action.busy} onLoad={(f) => change(() => setInput(f.text))} /> : null}
      <AreaField label={tool.input} labelClass="grid gap-2 text-sm font-medium" rows={7} maxLength={262144} value={input} disabled={action.busy} onChange={(e) => change(() => setInput(e.target.value))} />
      {allowFiles ? (
        <label className="grid gap-2 text-xs text-muted-foreground">
          Or load a local text file (up to 256 KiB)
          <Input type="file" disabled={action.busy} onChange={(e) => {
            const file = e.target.files?.[0]; e.target.value = "";
            if (file) void action.run(async () => { if (file.size > 262144) throw new Error("File exceeds 256 KiB."); const text = decodeEditableText(await file.arrayBuffer()); change(() => setInput(text)); });
          }} />
        </label>
      ) : null}
      {tool.secondary ? (
        <>
          <TextToolSource label="Additional source" disabled={action.busy} onLoad={(f) => change(() => setSecondary(f.text))} />
          <AreaField label={tool.secondary} labelClass="grid gap-2 text-sm font-medium" rows={5} maxLength={262144} value={secondary} disabled={action.busy} onChange={(e) => change(() => setSecondary(e.target.value))} />
        </>
      ) : null}
      <fieldset className="grid min-w-0 gap-4 sm:grid-cols-2" disabled={action.busy}>
        <legend className="sr-only">Processing options</legend>
        {tool.options?.map((o) => {
          const update = (v: string) => change(() => setOptions({ ...options, [o.key]: v }));
          return o.choices ? (
            <SelectField key={o.key} label={o.label} value={options[o.key]} disabled={action.busy} options={o.choices} onChange={update} className="grid content-start gap-2 text-sm font-medium" />
          ) : (
            <label key={o.key} className="grid content-start gap-2 text-sm font-medium">
              {o.label}
              <Input type={o.type ?? "text"} value={options[o.key]} maxLength={4096} autoComplete="off" onChange={(e) => update(e.target.value)} />
              {o.hint ? <span className="text-xs font-normal text-muted-foreground">{o.hint}</span> : null}
            </label>
          );
        })}
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={action.busy} onClick={() => void action.run(async () => { setResult(null); setResult(await runAgentTool(id, input, secondary, options)); })}>
          {action.busy ? "Processing…" : "Generate preview"}
        </Button>
        <p className="text-xs text-muted-foreground">256 KiB per input and output · Processes in your browser</p>
      </div>
      {action.error ? <Alert variant="destructive"><AlertDescription>{action.error}</AlertDescription></Alert> : null}
      {result ? <AgentOutput result={result} allowSave={allowFiles} /> : null}
    </section>
  );
}
