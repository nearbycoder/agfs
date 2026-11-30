import { useState, type ChangeEvent } from "react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { contextPack, readContextFiles, type AgentOutput as Output } from "~/lib/agent-tools";
import { useBrowserRead } from "~/lib/browser-helpers";
import { AgentOutput } from "./AgentOutput";
import { platform } from "./shared";

export function ContextPackBuilder() {
  const [paths, setPaths] = useState(""), [instructions, setInstructions] = useState(""), [budget, setBudget] = useState("8000");
  const [result, setResult] = useState<Output | null>(null), action = useBrowserRead();
  const edit = (set: (v: string) => void) => (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { set(e.target.value); setResult(null); };
  return (
    <section className="agent-tool-form" aria-label="Context pack builder">
      <p className="section-copy">
        Bundle up to 20 UTF-8 workspace files, in the order you choose, with paths and version ETags. The budget uses a UTF-8 bytes ÷ 3 estimate, not a model tokenizer. An oversized pack is refused without truncating content. Review files for sensitive data before passing them to an agent.
      </p>
      <form className="flex flex-col gap-4" onSubmit={(e) => {
        e.preventDefault(); setResult(null);
        void action.run(async (signal) => {
          const files = await readContextFiles(paths.split(/\r\n|\n|\r/).map((p) => p.trim()).filter(Boolean), async (path, s) => {
            const f = await platform("/text?path=" + encodeURIComponent(path), "GET", undefined, s);
            return { path: f.path, text: f.text, etag: f.etag };
          }, signal);
          const pack = contextPack(files, Number(budget), instructions);
          return { output: pack.output, filename: "agent-context.json", summary: `${files.length} files · approximately ${pack.estimatedTokens.toLocaleString()} tokens · No truncation` };
        }, setResult);
      }}>
        <label className="grid gap-2 text-sm font-medium">Workspace paths, one per line<Textarea rows={5} required disabled={action.busy} maxLength={82000} value={paths} placeholder={"/brief.md\n/inputs/data.json"} onChange={edit(setPaths)} /></label>
        <label className="grid gap-2 text-sm font-medium">Agent instructions<Textarea rows={4} disabled={action.busy} maxLength={16000} value={instructions} placeholder="Review these inputs and write your findings into /outputs…" onChange={edit(setInstructions)} /></label>
        <label className="grid gap-2 text-sm font-medium">Estimated token budget<Input type="number" min={100} max={100000} required disabled={action.busy} value={budget} onChange={edit(setBudget)} /></label>
        <Button className="self-start" disabled={action.busy}>{action.busy ? "Building context…" : "Build context pack"}</Button>
        {action.busy ? <Button type="button" variant="outline" onClick={action.cancel}>Cancel context loading</Button> : null}
      </form>
      {action.error ? <Alert variant="destructive"><AlertDescription>{action.error}</AlertDescription></Alert> : null}
      {result ? <AgentOutput result={result} /> : null}
    </section>
  );
}
