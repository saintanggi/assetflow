import { createContext, forwardRef, useContext } from "react";
import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { cn } from "../../lib/utils";
import { useTheme } from "../../context/ThemeContext";

export interface TableDarkProps {
  /** Varian kaca gelap — bila tidak diisi, mengikuti tema aplikasi
   *  (gelap di mode gelap, terang di mode terang). */
  dark?: boolean;
}

/** Nilai dark dari <Table> induk — merambat ke TableHeader/TableRow/
 *  TableHead di dalamnya supaya satu prop di <Table> cukup, mis.
 *  <Table dark={false}> di dalam Dialog terang membuat seluruh tabel
 *  terang walau tema aplikasi gelap. */
const TableDarkContext = createContext<boolean | undefined>(undefined);

/** Urutan: prop eksplisit di komponen ini > prop <Table> induk > tema. */
function useDarkProp(dark?: boolean) {
  const { theme } = useTheme();
  const inherited = useContext(TableDarkContext);
  return dark ?? inherited ?? theme === "dark";
}

export const Table = forwardRef<
  HTMLTableElement,
  HTMLAttributes<HTMLTableElement> & TableDarkProps
>(({ className, dark: darkProp, ...props }, ref) => {
  const dark = useDarkProp(darkProp);
  return (
  <TableDarkContext.Provider value={dark}>
  <div
    className={cn(
      "w-full overflow-x-auto rounded-xl border",
      dark ? "border-white/15 bg-white/[0.07]" : "border-ink-200 bg-[#ffffff]"
    )}
  >
    <table
      ref={ref}
      className={cn("w-full caption-bottom text-sm", className)}
      {...props}
    />
  </div>
  </TableDarkContext.Provider>
  );
});
Table.displayName = "Table";

export function TableHeader({
  className,
  dark: darkProp,
  ...props
}: HTMLAttributes<HTMLTableSectionElement> & TableDarkProps) {
  const dark = useDarkProp(darkProp);
  return (
    <thead className={cn(dark ? "bg-white/10" : "bg-[#EEF2F7]", className)} {...props} />
  );
}

export function TableBody({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn("[&_tr:last-child]:border-0", className)} {...props} />;
}

export function TableFooter({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return (
    <tfoot className={cn("border-t border-ink-200 bg-ink-50 font-bold", className)} {...props} />
  );
}

export function TableRow({
  className,
  dark: darkProp,
  ...props
}: HTMLAttributes<HTMLTableRowElement> & TableDarkProps) {
  const dark = useDarkProp(darkProp);
  return (
    <tr
      className={cn(
        "border-b transition-colors",
        dark
          ? "border-white/10 text-white hover:bg-white/5"
          : "border-ink-200 text-ink-700 hover:bg-brand-50/40",
        className
      )}
      {...props}
    />
  );
}

export function TableHead({
  className,
  dark: darkProp,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & TableDarkProps) {
  const dark = useDarkProp(darkProp);
  return (
    <th
      className={cn(
        "h-11 px-4 text-left align-middle text-xs font-extrabold uppercase tracking-wider",
        // dark = permukaan ikut tema (gelap di mode gelap, abu muda di mode
        // terang) -> teks token white yang ikut tema; terang literal
        // (kartu/dialog putih di kedua mode) -> teks gelap literal.
        dark ? "text-white" : "text-[#111827]",
        "whitespace-nowrap",
        className
      )}
      {...props}
    />
  );
}

export function TableCell({ className, ...props }: TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={cn("px-4 py-3 align-middle", className)} {...props} />;
}

export function TableCaption({ className, ...props }: HTMLAttributes<HTMLTableCaptionElement>) {
  return <caption className={cn("mt-4 text-sm text-ink-500", className)} {...props} />;
}
