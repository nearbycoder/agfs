import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "~/lib/browser-helpers";

const alertVariants = cva("relative w-full rounded-xl border px-4 py-3 text-sm shadow-sm [&>svg~*]:pl-7 [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:text-current", {
  variants: { variant: { default: "border-border bg-card text-foreground", destructive: "border-destructive/30 bg-destructive/10 text-destructive" } },
  defaultVariants: { variant: "default" },
});
export const Alert = ({ className, variant, ...props }: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) =>
  <div className={cn(alertVariants({ variant }), className)} role="alert" {...props} />;
export const AlertTitle = ({ className, ...props }: React.ComponentProps<"h5">) =>
  <h5 className={cn("mb-1 font-medium leading-none tracking-tight", className)} {...props} />;
export const AlertDescription = ({ className, ...props }: React.ComponentProps<"div">) =>
  <div className={cn("text-sm leading-6 [&_p]:leading-6", className)} {...props} />;
