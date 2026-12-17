import { forwardRef } from "react";
import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

type Variant = "default" | "destructive" | "outline" | "secondary" | "ghost" | "link";
type Size = "default" | "sm" | "lg" | "icon";

const variantClasses: Record<Variant, string> = {
  default:
    "bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] font-extrabold shadow-glow hover:from-brand-600 hover:to-brand-800 active:to-brand-900",
  destructive: "bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] font-extrabold shadow-glow hover:from-brand-600 hover:to-brand-800 active:to-brand-900",
  outline: "border border-ink-200 bg-[#ffffff] text-[#1F2937] hover:bg-ink-50 hover:border-ink-300",
  secondary: "bg-ink-100 text-[#1F2937] hover:bg-ink-200",
  ghost: "text-ink-600 hover:bg-ink-100 hover:text-[#1F2937]",
  link: "text-brand-600 underline-offset-4 hover:underline",
};

const sizeClasses: Record<Size, string> = {
  default: "h-10 px-4 py-2",
  sm: "h-8 rounded-md px-3 text-xs",
  lg: "h-11 rounded-md px-6 text-base",
  icon: "h-10 w-10",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", type = "button", ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(
        "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl text-sm font-bold transition-all duration-200 active:scale-[0.98]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600 focus-visible:ring-offset-2 focus-visible:ring-offset-[#ffffff]",
        "disabled:pointer-events-none disabled:opacity-50",
        variantClasses[variant],
        sizeClasses[size],
        className
      )}
      {...props}
    />
  )
);
Button.displayName = "Button";
