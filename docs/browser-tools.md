# Browser workspace tools

All features run on the existing AGFS Workers, D1, R2, and browser APIs using your current workspace permissions. Open `/app/files` or press **Ctrl/Command K** to reach pages and tools.

| Feature | Where and how to use it |
|---|---|
| Favorites | Library: shortcut up to 200 file/folder paths per person/workspace. |
| Saved searches | Search: save, reuse, rename, or delete up to 100 named filter sets per person/workspace. |
| File notes | File tools: shared annotations up to 4,000 chars with revision checks; viewers can read. |
| Collections | Library: up to 50 personal sets of 200 files; deleting a collection leaves files intact. |
| Advanced search | Search: combine kind, size, date, path, text, and tag filters with cursor pagination. |
| Storage insights | Storage insights: folder-scoped totals, largest files, file types, and folder usage. |
| Duplicate finder | Storage insights: groups matching checksum and size; reports potential savings without deleting. |
| Text editor | File tools: open, edit, create, or copy UTF-8 files up to 256 KiB with conditional saves and unsaved prompts. |
| File templates | File tools: Markdown, JSON, CSV, or handoff templates (up to 50 personal) with `{{name}}`/`{{date}}` substitution; refuses existing paths. |
| Batch rename | Files: preview find/replace and prefix/suffix on up to 50 canonical paths, then apply atomically (16 KiB body cap). |
| CSV inspector | File tools: comma/semicolon/tab parsing, headers, filtering, 50-row pages (max 5,000 rows, 200 columns). |
| JSON inspector | File tools: validate, search, tree/formatted/raw views (max 40 levels, 10,000 values); formatted view preserves exact number literals and duplicate keys. |
| Text comparison | File tools: line-numbered diff with whitespace normalization and changes-only view (max 1,500 lines/file, 1M pairs). |
| Folder README | Files: renders headings, lists, and code safely (HTML/links/images inert; max 5,000 lines). |
| Command palette | Ctrl/Command K: keyboard navigation across pages and tool panels. |
| Recent files | Library: last 100 browser-opened/downloaded files (excludes agent tokens); clearable. |
| Activity explorer | Activity: filter by action, path, actor/token, and date, then export up to 5,000 events with formula-safe CSV. |
| Run comparison | Agent runs: compare status, timing, metadata, retained inputs, and relative output manifests. |
| Share review | Shares: filter active/expired/revoked/expiring links and bulk-revoke up to 50 active shares. |
| Folder upload | Files: upload up to 500 nested files with pause/resume/retry; never replaces existing files. |

Favorites, collections, saved searches, templates, and recent history are scoped per person and workspace; file notes are shared with readers. Favorites, collections, notes, and recent entries follow file IDs across renames and clear on deletion. Text tools enforce a permission-checked 256 KiB UTF-8 read limit.
