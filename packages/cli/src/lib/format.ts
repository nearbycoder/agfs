import readline from "node:readline";
import type { AccountSummary, FsEntry, FsTreeNode } from "@agfs/contracts";

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function renderAccountSummary(summary: AccountSummary) {
  const pct = summary.storageLimitBytes > 0 ? Math.round((summary.storageUsedBytes / summary.storageLimitBytes) * 100) : 0;
  const status = summary.isOverLimit ? `Over by ${formatStorageBytes(summary.storageUsedBytes - summary.storageLimitBytes)}` : `${pct}% used`;
  const filled = summary.storageLimitBytes > 0 ? Math.round(Math.min(summary.storageUsedBytes / summary.storageLimitBytes, 1) * 24) : 0;
  const meter = `[${"#".repeat(filled).padEnd(24, "-")}]`;
  const lines = [
    `Plan      ${summary.planName}`,
    `Used      ${formatStorageBytes(summary.storageUsedBytes)} / ${formatStorageBytes(summary.storageLimitBytes)}`,
    `Left      ${formatStorageBytes(summary.storageRemainingBytes)}`,
    `Status    ${status}`,
    `Meter     ${meter}`,
    ...(summary.paidPlanComingSoon && summary.planId === "free" ? ["Upgrade   Paid self-serve is coming soon"] : []),
  ];
  const title = "AGFS storage", width = Math.max(title.length, ...lines.map((l) => l.length));
  return [`╭${"─".repeat(width + 2)}╮`, `│ ${title.padEnd(width)} │`, ...lines.map((l) => `│ ${l.padEnd(width)} │`), `╰${"─".repeat(width + 2)}╯`].join("\n");
}

export function renderEntries(entries: FsEntry[]) {
  if (!entries.length) return "(empty)";
  return entries.map((e) => `${e.path}\t${e.kind}\t${e.size == null ? "folder" : `${e.size} bytes`}`).join("\n");
}

function appendTreeNode(out: string[], node: FsTreeNode, prefix: string, isLast: boolean): void {
  out.push(`${prefix ? `${prefix}${isLast ? "└─ " : "├─ "}` : ""}${node.name}${node.kind === "folder" ? "/" : ""}`);
  const nextPrefix = prefix ? `${prefix}${isLast ? "   " : "│  "}` : "";
  const children = (node.children ?? []) as FsTreeNode[];
  for (let i = 0; i < children.length; i++) appendTreeNode(out, children[i], nextPrefix, i === children.length - 1);
}

export function renderTree(nodes: FsTreeNode[]): string {
  if (!nodes.length) return "(empty)";
  const lines: string[] = [];
  for (let i = 0; i < nodes.length; i++) appendTreeNode(lines, nodes[i], "", i === nodes.length - 1);
  return lines.join("\n");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

export class TransferProgress {
  private current = 0;
  private readonly startedAt = Date.now();
  private lastRenderAt = 0;
  private readonly isInteractive = Boolean(process.stderr.isTTY);
  constructor(private readonly label: string, private readonly totalBytes: number) {}

  update(currentBytes: number) {
    this.current = currentBytes;
    if (!this.isInteractive) return;
    const now = Date.now();
    if (now - this.lastRenderAt < 50 && (this.totalBytes <= 0 || currentBytes < this.totalBytes)) return;
    this.lastRenderAt = now;
    this.render();
  }
  complete() { if (this.totalBytes > 0) this.current = this.totalBytes; this.render(true); }
  fail() { if (this.isInteractive) process.stderr.write("\n"); }

  private render(done = false) {
    const elapsed = Math.max(Date.now() - this.startedAt, 1), rate = this.current / (elapsed / 1000), width = 20;
    const hasTotal = this.totalBytes > 0, ratio = hasTotal ? Math.min(this.current / this.totalBytes, 1) : 0;
    const filled = Math.round(ratio * width);
    const bar = hasTotal
      ? `${"=".repeat(Math.max(0, filled - 1))}${filled > 0 ? ">" : ""}${" ".repeat(width - filled)}`
      : "=".repeat((Math.floor(elapsed / 120) % width) + 1).padEnd(width, " ");
    const etaMs = rate > 0 && hasTotal ? ((this.totalBytes - this.current) / rate) * 1000 : 0;
    const detail = hasTotal
      ? `${String(Math.round(ratio * 100)).padStart(3)}% ${formatStorageBytes(this.current)}/${formatStorageBytes(this.totalBytes)} ${formatStorageBytes(Math.round(rate))}/s${done ? "" : ` ETA ${formatDuration(etaMs)}`}`
      : `${formatStorageBytes(this.current)} transferred ${formatStorageBytes(Math.round(rate))}/s`;
    const label = this.label.length <= 26 ? this.label : `${this.label.slice(0, 25)}…`;
    const line = `${label.padEnd(27)} [${bar}] ${detail}`;
    if (this.isInteractive) {
      readline.cursorTo(process.stderr, 0);
      process.stderr.write(line);
      readline.clearLine(process.stderr, 1);
      if (done) process.stderr.write("\n");
    } else if (done) process.stderr.write(`${line}\n`);
  }
}

export const summarizeFolderDownload = (fileCount: number, destination: string) =>
  `Downloaded ${fileCount} ${fileCount === 1 ? "file" : "files"} into ${destination}`;
