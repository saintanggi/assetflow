import { supabase } from "./supabase";

export interface ChatMsg {
  role: "user" | "assistant";
  content: string;
}

export interface ChatFile {
  nama_file: string;
  baris: Record<string, string | number | null | undefined>[];
}

export interface ChatResponse {
  reply: string;
  file?: ChatFile;
}

/** Validasi bentuk file dari server; abaikan bila tidak sesuai. */
function parseFile(value: unknown): ChatFile | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const f = value as Record<string, unknown>;
  if (typeof f.nama_file !== "string" || !f.nama_file) return undefined;
  if (!Array.isArray(f.baris)) return undefined;
  return { nama_file: f.nama_file, baris: f.baris as ChatFile["baris"] };
}

/**
 * Kirim riwayat chat ke serverless function /api/chat.
 * Token login user dikirim di header Authorization supaya RLS user
 * tersebut yang berlaku di sisi server.
 */
export async function sendChat(messages: ChatMsg[]): Promise<ChatResponse> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) {
    throw new Error("Sesi login tidak ditemukan. Silakan login ulang.");
  }
  let res: Response;
  try {
    res = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ messages: messages.slice(-10) }),
    });
  } catch {
    throw new Error("Tidak dapat terhubung ke server AI. Periksa koneksi lalu coba lagi.");
  }
  const data = (await res.json().catch(() => ({}))) as {
    reply?: unknown;
    error?: unknown;
    file?: unknown;
  };
  if (typeof data.error === "string" && data.error) {
    throw new Error(data.error);
  }
  if (!res.ok) {
    throw new Error("Server AI tidak merespons. Coba lagi beberapa saat lagi.");
  }
  if (typeof data.reply !== "string" || !data.reply) {
    throw new Error("Jawaban AI tidak dapat dibaca. Coba lagi.");
  }
  const file = parseFile(data.file);
  return file ? { reply: data.reply, file } : { reply: data.reply };
}
