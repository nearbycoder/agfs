import type * as React from "react";
import { cn } from "~/lib/browser-helpers";

export const Table = ({ className, scrollClassName, ...props }: React.ComponentProps<"table"> & { scrollClassName?: string }) => (
  <div className={cn("data-table relative w-full min-w-0 overflow-auto rounded-xl border", scrollClassName)} tabIndex={0} role="region" aria-label={props["aria-label"] ?? "Scrollable table"}>
    <table className={cn("w-full caption-bottom text-sm", className)} {...props} />
  </div>
);
export const TableHeader = ({ className, ...props }: React.ComponentProps<"thead">) =>
  <thead className={cn("sticky top-0 z-10 bg-muted/60 [&_tr]:border-b [&_tr]:border-border", className)} {...props} />;
export const TableBody = ({ className, ...props }: React.ComponentProps<"tbody">) =>
  <tbody className={cn("[&_tr:last-child]:border-0", className)} {...props} />;
export const TableRow = ({ className, ...props }: React.ComponentProps<"tr">) =>
  <tr className={cn("border-b border-border/60 transition-colors hover:bg-muted/50 data-[selected=true]:bg-accent/70 data-[selected=true]:shadow-[inset_2px_0_0_var(--foreground)]", className)} {...props} />;
export const TableHead = ({ className, ...props }: React.ComponentProps<"th">) =>
  <th scope="col" className={cn("h-10 px-4 text-left align-middle text-[11px] font-medium tracking-wide text-muted-foreground", className)} {...props} />;
export const TableCell = ({ className, ...props }: React.ComponentProps<"td">) =>
  <td className={cn("px-4 py-3 align-middle text-[13px] text-foreground", className)} {...props} />;
