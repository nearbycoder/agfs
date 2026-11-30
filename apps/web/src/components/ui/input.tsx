import type * as React from "react";
import { cn } from "~/lib/browser-helpers";

export const Input = ({ className, type, ...props }: React.ComponentProps<"input">) =>
  <input className={cn("flex h-10 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground shadow-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50 file:border-0 file:bg-transparent file:text-sm", className)} type={type} {...props} />;
