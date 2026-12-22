import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold transition-colors whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground border-transparent",
        secondary: "bg-secondary text-secondary-foreground border-border",
        outline: "bg-card text-muted-foreground border-border",
        success:
          "bg-[#ecfdf3] text-[#087a4f] border-[#a6f4c5] dark:bg-[#0f3328] dark:text-[#5dd6a5] dark:border-[#16a25f]/60",
        warning:
          "bg-[#fffaeb] text-[#a05600] border-[#fedf89] dark:bg-[#38280f] dark:text-[#f4cf8b] dark:border-[#d9a46c]/60",
        destructive:
          "bg-[#fef3f2] text-[#bf3636] border-[#fecdca] dark:bg-[#3b1919] dark:text-[#ff8f8f] dark:border-[#ef4444]/60",
        info:
          "bg-[#f0f9ff] text-[#026aa2] border-[#b9e6fe] dark:bg-[#142b4f] dark:text-[#8fbaff] dark:border-[#3b82f6]/60",
        indigo:
          "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-300 dark:border-indigo-500/30",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants };
