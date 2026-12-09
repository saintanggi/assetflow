import { supabase } from "./supabase";

export interface ChatMsg {
  role: "user" | "assistant";
  content: string;
}

/**
 * Kirim riwayat chat ke serverless function /api/chat.
 * Token login user dikirim di header Authorization supaya RLS user
 * tersebut yang berlaku di sisi server.
 */
export async function sendChat(messages: ChatMsg[]): Promise<string> {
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
  const data = (await res.json().catch(() => ({}))) as { reply?: unknown; error?: unknown };
  if (typeof data.error === "string" && data.error) {
    throw new Error(data.error);
  }
  if (!res.ok) {
    throw new Error("Server AI tidak merespons. Coba lagi beberapa saat lagi.");
  }
  if (typeof data.reply !== "string" || !data.reply) {
    throw new Error("Jawaban AI tidak dapat dibaca. Coba lagi.");
  }
  return data.reply;
}
