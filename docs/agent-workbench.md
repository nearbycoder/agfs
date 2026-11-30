# Agent workbench

Open **Automation & settings → Agent workbench** at `/app/agent-tools` or use **Ctrl/Command K**. Provides 15 browser transformation tools and 5 run-management improvements using existing APIs, auth, and storage contracts.

| # | Tool | Behavior |
| --- | --- | --- |
| 1 | Context pack builder | Bundle 1–20 accessible UTF-8 files with instructions, paths, and ETags in order; refuses oversized packs without truncation. |
| 2 | Context chunker | Split context on whole lines with chunk numbers, line ranges, and 0–20 overlap lines; rejects indivisible oversized lines. |
| 3 | Prompt variable renderer | Substitute `{{name}}` variables once as literal text from a JSON string map; reports missing/invalid keys. |
| 4 | JSON merge patch | Preview RFC 7396 recursive object merging, null-key removal, and array/scalar replacement. |
| 5 | JSON Pointer redaction | Replace selected pointer values with `[REDACTED]`; rejects missing or malformed paths. |
| 6 | JSON shape profiler | Inventory observed paths, types, and counts with wildcard array paths (sample profile, not schema). |
| 7 | JSON record selector | Filter arrays by exact JSON, substring, or pointer presence/absence (distinguishing null vs missing). |
| 8 | JSON array to JSONL | Emit one exact JSON value per line, including scalars and null. |
| 9 | JSONL to JSON array | Combine valid records, skip blank lines, report malformed line numbers, enforce depth/value bounds. |
| 10 | CSV column projection | Select and reorder distinct named columns; rejects unknown/duplicate headers and ragged rows. |
| 11 | CSV keyed join | Left/inner joins on a common column requiring unique nonempty right keys; resolves header collisions. |
| 12 | CSV to Markdown table | Escape pipes, backslashes, and HTML angle brackets; normalize multiline cells. |
| 13 | Line set comparison | Compute shared, left-only, right-only, or union unique lines preserving first-seen order with optional trimming. |
| 14 | Path scope tester | Preview absolute-path globs (`*`, `**`, `**/`, `?`) with a work bound without changing permissions. |
| 15 | Webhook signature verifier | Verify exact bytes with Web Crypto HMAC-SHA256, rotation signatures, and 5-minute freshness locally (no network). |
| 16 | Run explorer | Search loaded runs by name, folder, ID, or metadata and filter by status. |
| 17 | Run metadata | Attach up to 30 string labels (8 KiB) when starting a run via the existing run API. |
| 18 | Rerun preparation | Pre-fill a new run with prior input paths/metadata and a new output folder (captures live versions on start). |
| 19 | Markdown run report | Preview, copy, download, or save run metadata, retained inputs, outputs, ETags, and checksums. |
| 20 | Selection-to-run shortcut | Select 1–50 files in Files to pre-populate run inputs without starting or modifying files. |

## Bounds and data handling

- **Limits**: 256 KiB max input and generated output; lossless JSON keeps exact numbers, rejects duplicate keys, and enforces 40-level / 10,000-value bounds; CSV enforces 5,000-row / 200-column bounds and formula-safe exports.
- **Context packs & redaction**: Token counts are estimated heuristically as UTF-8 bytes / 3. Redaction covers only explicitly selected pointers and is not automatic secret detection.
- **Safety**: Saving generated outputs uses `ifMatch: null` (never overwrites existing files). The webhook verifier never loads/saves workspace files or makes network requests.

## Validation

Run `pnpm test`, `pnpm check`, and `pnpm --filter @agfs/web build`. Unit tests cover lossless JSON, patch/redaction, CSV joins/projection, glob bounds, chunking, budget refusal, webhook signatures, and run shortcuts/reports.
