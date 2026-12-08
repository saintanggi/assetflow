import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

type BadgeVariant =
  | "default"
  | "secondary"
  | "destructive"
  | "outline"
  | "success"
  | "warning"
  | "info";

const variantClasses: Record<BadgeVariant, string> = {
  // Badge selalu terang (latar -50 + teks -700) di kedua mode — karena itu
  // ring-*-100 di sini dipin ke nilai literal, BUKAN token yang ikut tema.
  default: "bg-brand-50 text-brand-700 ring-1 ring-inset ring-[#FEE2E2]",
  secondary: "bg-ink-100 text-ink-600 ring-1 ring-inset ring-ink-200",
  destructive: "bg-rose-50 text-brand-700 ring-1 ring-inset ring-[#FECACA]",
  outline: "bg-[#ffffff] text-ink-600 ring-1 ring-inset ring-ink-200",
  success: "bg-ok-50 text-ok-700 ring-1 ring-inset ring-[#DCFCE7]",
  warning: "bg-warn-50 text-warn-700 ring-1 ring-inset ring-[#FEF3C7]",
  info: "bg-info-50 text-info-700 ring-1 ring-inset ring-[#DBEAFE]",
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
}

export function Badge({ className, variant = "default", ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
        variantClasses[variant],
        className
      )}
      {...props}
    />
  );
}
