import { forwardRef } from "react";
import type { SelectHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  options: SelectOption[];
  placeholder?: string;
  onValueChange?: (value: string) => void;
}

/** Select native yang di-style — andal & mudah diuji. */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  {
    className,
    options,
    placeholder,
    onValueChange,
    onChange,
    value,
    ...props
  },
  ref
) {
  // <option> SELALU diberi warna ikut tema (text-white): teks opsi harus
  // cocok dengan popup native, dan popup itu mengikuti color-scheme root
  // (gelap di mode gelap, terang di mode terang — lihat src/index.css).
  // JANGAN paksa di select: itu membuat popup selalu
  // gelap, sementara text-white di mode terang = teks gelap, sehingga
  // popup gelap + teks gelap = tidak terbaca (bug Jenis Stok, 8 Des 2026).
  // Opsi mewarisi warna select bila tanpa class, tapi field select bisa
  // saja dipin terang (bg-[#ffffff] text-[#1F2937]) — di mode gelap itu
  // juga tidak terbaca. Class eksplisit di opsi menutup kedua kasus.
  return (
    <select
      ref={ref}
      value={value ?? ""}
      onChange={(e) => {
        onChange?.(e);
        onValueChange?.(e.target.value);
      }}
      className={cn(
        "flex h-10 w-full rounded-lg border border-ink-200 bg-[#ffffff] px-3 py-2 text-sm text-[#1F2937]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600/30 focus-visible:border-brand-600",
        "disabled:cursor-not-allowed disabled:bg-ink-50 disabled:opacity-60",
        !value && "text-ink-500",
        className
      )}
      {...props}
    >
      {placeholder !== undefined && (
        <option value="" className="text-white">
          {placeholder}
        </option>
      )}
      {options.map((o) => (
        <option key={o.value} value={o.value} className="text-white">
          {o.label}
        </option>
      ))}
    </select>
  );
});
