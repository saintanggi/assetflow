import { useEffect, useRef, useState } from "react";
import { Download, Send, X } from "lucide-react";
import { toast } from "sonner";
import { AgentMascot } from "./AgentMascot";
import { parseBoldSegments } from "../lib/chatText";
import { exportToExcel } from "../lib/excel";
import { sendChat } from "../lib/aiChat";
import type { ChatFile, ChatMsg } from "../lib/aiChat";
import { cn } from "../lib/utils";

interface WidgetMessage extends ChatMsg {
  id: number;
  isError?: boolean;
  file?: ChatFile;
}

const CONTOH_PERTANYAAN = [
  "Stok Speaker PC berapa?",
  "Barang keluar kemarin apa saja?",
  "Laporan bulan November 2026",
  "Buatkan laporan Excel barang keluar kemarin",
];

const PESAN_AWAL: WidgetMessage = {
  id: 0,
  role: "assistant",
  content:
    "Halo! Saya Agent gudang AssetFlow. Tanya stok barang, barang keluar per tanggal/gerai, laporan bulanan, atau minta laporan Excel — saya jawab dari data sistem. Coba salah satu contoh di bawah ini.",
};

let nextId = 1;

/** Tombol unduh file Excel yang disiapkan agent (dipakai di bawah jawaban). */
function FileDownloadButton({ file }: { file: ChatFile }) {
  return (
    <button
      type="button"
      onClick={() =>
        void exportToExcel(file.nama_file, file.baris).catch(() =>
          toast.error("Gagal memuat pustaka Excel. Periksa koneksi lalu coba lagi.")
        )
      }
      className="mt-2 flex items-center gap-1.5 rounded-xl bg-gradient-to-b from-brand-500 to-brand-700 px-2.5 py-1.5 text-xs font-bold text-[#ffffff] shadow-glow transition-all hover:from-brand-600 hover:to-brand-800"
    >
      <Download className="h-3.5 w-3.5" />
      Unduh {file.nama_file} ({file.baris.length} baris)
    </button>
  );
}

/**
 * Widget chat AI — tombol melayang di pojok kanan bawah + panel tanya jawab.
 * Hanya dipasang di AppLayout (area login); riwayat hanya di memori sesi
 * browser, tidak disimpan ke database.
 */
export function AiChatWidget() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<WidgetMessage[]>([PESAN_AWAL]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending, open]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open ]);

  const kirim = async (teks: string) => {
    const pertanyaan = teks.trim();
    if (!pertanyaan || sending) return;
    const userMsg: WidgetMessage = { id: nextId++, role: "user", content: pertanyaan };
    const riwayat = [...messages, userMsg];
    setMessages(riwayat);
    setInput("");
    setSending(true);
    try {
      const { reply, file } = await sendChat(
        riwayat.map((m) => ({ role: m.role, content: m.content }))
      );
      setMessages((prev) => [
        ...prev,
        { id: nextId++, role: "assistant", content: reply, file },
      ]);
    } catch (e) {
      setMessages((prev) => [
        ...prev,
        {
          id: nextId++,
          role: "assistant",
          content: e instanceof Error ? e.message : "Terjadi kesalahan. Coba lagi.",
          isError: true,
        },
      ]);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  return (
    <>
      {/* Panel chat */}
      {open && (
        <div
          role="dialog"
          aria-label="Tanya Agent"
          className="fixed bottom-[7.5rem] right-4 z-50 flex h-[min(480px,calc(100dvh-11rem))] w-[calc(100vw-2rem)] max-w-[380px] flex-col overflow-hidden rounded-xl border border-white/10 bg-shell/95 shadow-[0_18px_48px_rgba(0,0,0,0.45)] backdrop-blur-xl print:hidden lg:bottom-24 lg:right-6"
        >
          <div className="flex items-center gap-2.5 border-b border-white/10 bg-gradient-to-r from-brand-600/15 to-transparent px-4 py-3">
            <AgentMascot className="h-9 w-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-display text-sm font-extrabold text-white">Tanya Agent</p>
              <p className="flex items-center gap-1.5 truncate text-xs text-ink-300">
                <span className="agent-online-dot inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-ok-500" />
                Asisten gudang — hanya membaca data
              </p>
            </div>
            <button
              type="button"
              aria-label="Tutup chat"
              onClick={() => setOpen(false)}
              className="rounded-xl p-1.5 text-ink-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
            {messages.map((m) => (
              <div key={m.id} className={cn("flex items-end gap-2", m.role === "user" && "justify-end")}>
                {m.role === "assistant" && (
                  <AgentMascot className="h-6 w-6 shrink-0 rounded-full" />
                )}
                <div
                  className={cn(
                    "max-w-[85%] whitespace-pre-wrap rounded-xl px-3 py-2 text-sm font-medium leading-relaxed",
                    m.role === "user"
                      ? "rounded-br-md bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] shadow-glow"
                      : m.isError
                        ? "rounded-bl-md border border-warn-500/40 bg-warn-500/10 text-white"
                        : "rounded-bl-md border border-white/10 bg-white/[0.07] text-white"
                  )}
                >
                  {parseBoldSegments(m.content).map((seg, i) =>
                    seg.bold ? <strong key={i}>{seg.text}</strong> : <span key={i}>{seg.text}</span>
                  )}
                  {m.file && <FileDownloadButton file={m.file} />}
                </div>
              </div>
            ))}
            {sending && (
              <div className="flex items-end gap-2">
                <AgentMascot className="h-6 w-6 shrink-0 rounded-full" />
                <div className="flex items-center gap-1.5 rounded-xl rounded-bl-md border border-white/10 bg-white/[0.07] px-3 py-2.5">
                  <span className="h-2 w-2 animate-bounce rounded-full bg-ink-300" />
                  <span
                    className="h-2 w-2 animate-bounce rounded-full bg-ink-300"
                    style={{ animationDelay: "150ms" }}
                  />
                  <span
                    className="h-2 w-2 animate-bounce rounded-full bg-ink-300"
                    style={{ animationDelay: "300ms" }}
                  />
                </div>
              </div>
            )}
          </div>

          {messages.length <= 1 && (
            <div className="flex flex-wrap gap-1.5 px-4 pb-2">
              {CONTOH_PERTANYAAN.map((c) => (
                <button
                  key={c}
                  type="button"
                  disabled={sending}
                  onClick={() => void kirim(c)}
                  className="rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-1 text-xs font-bold text-ink-300 transition-colors hover:border-brand-500/40 hover:bg-white/10 hover:text-white disabled:opacity-50"
                >
                  {c}
                </button>
              ))}
            </div>
          )}

          <form
            className="flex items-center gap-2 border-t border-white/10 p-3"
            onSubmit={(e) => {
              e.preventDefault();
              void kirim(input);
            }}
          >
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Tanya stok, barang keluar, laporan…"
              maxLength={500}
              aria-label="Tulis pertanyaan"
              className="h-10 min-w-0 flex-1 rounded-xl border border-white/10 bg-white/10 px-3 text-sm text-white placeholder:text-ink-300 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/25"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              aria-label="Kirim pertanyaan"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] shadow-glow transition-all hover:from-brand-600 hover:to-brand-800 disabled:opacity-50"
            >
              <Send className="h-4 w-4" />
            </button>
          </form>
        </div>
      )}

      {/* Tombol melayang */}
      <button
        type="button"
        aria-label={open ? "Tutup Agent" : "Tanya Agent"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group fixed bottom-20 right-4 z-50 flex items-center gap-2 rounded-full bg-gradient-to-b from-brand-500 to-brand-700 py-2.5 pl-2.5 pr-4 text-sm font-extrabold text-[#ffffff] shadow-glow transition-transform hover:scale-105 print:hidden lg:bottom-6 lg:right-6"
      >
        {open ? (
          <X className="h-5 w-5" />
        ) : (
          <span className="relative flex h-8 w-8 shrink-0">
            <span className="agent-ring pointer-events-none absolute -inset-1 rounded-full border-2 border-[#ffffff]/50" />
            <AgentMascot className="agent-float h-8 w-8 rounded-full transition-transform group-hover:-rotate-6" />
          </span>
        )}
        <span>{open ? "Tutup" : "Tanya Agent"}</span>
      </button>
    </>
  );
}
