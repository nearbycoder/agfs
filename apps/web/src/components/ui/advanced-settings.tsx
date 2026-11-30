import { SlidersHorizontal } from "lucide-react";
import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { cn } from "~/lib/browser-helpers";
import { Disclosure, DisclosureSummary } from "./disclosure";

export function AdvancedSettings({ children, summary, title = "Advanced settings", className, lazy = false }: { children: ReactNode; summary: string; title?: string; className?: string; lazy?: boolean }) {
  const [open, setOpen] = useState(false), [revealInvalid, setRevealInvalid] = useState(false);
  return (
    <Disclosure lazy={lazy} className={cn("advanced-settings", className)} open={open} data-invalid-reveal={revealInvalid || undefined}
      onToggle={(e) => { setOpen(e.currentTarget.open); if (!e.currentTarget.open) setRevealInvalid(false); }}
      onInvalidCapture={(e) => { const f = e.target; flushSync(() => { setRevealInvalid(true); setOpen(true); }); if (f instanceof HTMLElement) f.focus(); }}>
      <DisclosureSummary>
        <SlidersHorizontal className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          <span className="block font-medium">{title}</span>
          <span className="mt-1 block text-xs font-normal leading-5 text-muted-foreground">{summary}</span>
        </span>
      </DisclosureSummary>
      {children}
    </Disclosure>
  );
}
