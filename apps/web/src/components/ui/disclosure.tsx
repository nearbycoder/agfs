import { Children, useState, type ComponentProps } from "react";
import { cn } from "~/lib/browser-helpers";

export function Disclosure({ children, className, defaultOpen = false, lazy = false, open: controlledOpen, onToggle, ...props }: ComponentProps<"details"> & { defaultOpen?: boolean; lazy?: boolean }) {
  const [open, setOpen] = useState(defaultOpen), [visited, setVisited] = useState(defaultOpen || !!controlledOpen);
  const [summary, ...content] = Children.toArray(children);
  return (
    <details {...props} open={controlledOpen ?? open} className={cn("disclosure", className)}
      onToggle={(e) => { setOpen(e.currentTarget.open); if (e.currentTarget.open) setVisited(true); onToggle?.(e); }}>
      {summary}
      <div className="disclosure-body">{!lazy || visited || controlledOpen ? content : null}</div>
    </details>
  );
}
export const DisclosureSummary = ({ className, ...props }: ComponentProps<"summary">) =>
  <summary className={cn("disclosure-summary", className)} {...props} />;
