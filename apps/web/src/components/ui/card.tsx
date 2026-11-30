import type * as React from "react";
import { cn } from "~/lib/browser-helpers";

export const Card = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("ui-card rounded-xl border bg-card text-card-foreground shadow-[0_1px_3px_#09090b05]", className)} {...props} />;
export const CardHeader = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("ui-card-header flex flex-col gap-1.5 p-4 sm:p-6", className)} {...props} />;
export const CardTitle = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("text-base font-semibold tracking-tight text-foreground", className)} {...props} />;
export const CardDescription = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("text-sm leading-6 text-muted-foreground", className)} {...props} />;
export const CardContent = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("ui-card-content p-4 pt-0 sm:p-6 sm:pt-0", className)} {...props} />;
export const CardFooter = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("flex items-center p-4 pt-0 sm:p-6 sm:pt-0", className)} {...props} />;
