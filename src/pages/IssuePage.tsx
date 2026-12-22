import type { HTMLAttributes } from "react";
import { cn } from "../lib/utils";
import { PageHeader } from "../components/PageHeader";
import {
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
import { TransactionForm } from "../features/transactions/TransactionForm";

/** Permukaan kaca gelap — sama seperti dashboard & Stok Kondisi. */
function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_10px_36px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-colors duration-300 hover:border-brand-500/30 hover:bg-white/[0.07]",
        className
      )}
      {...props}
    />
  );
}

export function IssuePage() {
  return (
    <div>
      <PageHeader
        title="Barang Keluar"
        description="Catat pengeluaran barang dari gudang"
      />
      <GlassCard className="border-brand-500/40">
        <CardHeader>
          <CardTitle className="font-extrabold text-white">Form Barang Keluar</CardTitle>
          <CardDescription className="text-ink-300">
            Stok yang dikeluarkan tidak boleh melebihi saldo yang tersedia —
            batas ini divalidasi oleh database.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <TransactionForm
            type="out"
            typeLabel="Barang Keluar"
            needSource
            needDest={false}
            submitLabel="Posting Barang Keluar"
          />
        </CardContent>
      </GlassCard>
    </div>
  );
}
