/**
 * Vercel serverless function: POST /api/chat
 *
 * Menerima riwayat chat singkat dari frontend, menjalankan agent AI
 * (src/lib/aiAgent.ts) dengan LLM NVIDIA NIM, dan mengembalikan jawaban.
 * Data dibaca dari Supabase memakai token user yang login (header
 * Authorization), sehingga RLS user tersebut yang berlaku. Fungsi ini
 * HANYA membaca data — tidak ada tulis ke database.
 *
 * Env yang dibutuhkan di Vercel (Production):
 * - NVIDIA_API_KEY        (kunci NVIDIA NIM — ditambahkan admin di dashboard)
 * - VITE_SUPABASE_URL     (sudah ada)
 * - VITE_SUPABASE_ANON_KEY (sudah ada)
 */
import { createClient } from "@supabase/supabase-js";
import { runAgentChat } from "../src/lib/aiAgent.js";
import type { ChatMessage } from "../src/lib/aiAgent.js";

interface ApiRequest {
  method?: string;
  headers: { authorization?: string | string[] };
  body?: unknown;
}

interface ApiResponse {
  status(code: number): ApiResponse;
  json(body: Record<string, unknown>): void;
}

function parseMessages(body: unknown): ChatMessage[] | null {
  if (typeof body !== "object" || body === null) return null;
  const raw = (body as { messages?: unknown }).messages;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ChatMessage[] = [];
  for (const m of raw) {
    if (typeof m !== "object" || m === null) return null;
    const item = m as { role?: unknown; content?: unknown };
    if (
      (item.role !== "user" && item.role !== "assistant") ||
      typeof item.content !== "string" ||
      item.content.trim() === ""
    ) {
      return null;
    }
    out.push({ role: item.role, content: item.content });
  }
  return out;
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Metode tidak diizinkan." });
    return;
  }
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    res.status(503).json({
      error:
        "Kunci API AI belum dipasang di Vercel. Tambahkan env NVIDIA_API_KEY di dashboard Vercel (Settings → Environment Variables → Production), lalu redeploy.",
    });
    return;
  }
  const messages = parseMessages(req.body);
  if (!messages) {
    res.status(400).json({ error: "Isi pesan tidak valid." });
    return;
  }
  const authHeader = req.headers.authorization;
  const token =
    typeof authHeader === "string" ? authHeader.replace(/^Bearer\s+/i, "") : "";
  if (!token) {
    res.status(401).json({ error: "Silakan login dulu untuk memakai asisten AI." });
    return;
  }
  const url = process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    res.status(500).json({ error: "Konfigurasi database belum lengkap di server." });
    return;
  }
  try {
    const db = createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { reply, file } = await runAgentChat({ messages, db, apiKey });
    res.status(200).json(file ? { reply, file } : { reply });
  } catch (e) {
    res.status(500).json({
      error: e instanceof Error ? `Terjadi kesalahan: ${e.message}` : "Terjadi kesalahan di server.",
    });
  }
}
