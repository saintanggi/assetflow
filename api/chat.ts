/**
 * Vercel serverless function: POST /api/chat
 *
 * Menerima riwayat chat singkat dari frontend, menjalankan agent AI
 * (src/lib/aiAgent.ts) dengan LLM NVIDIA NIM, dan mengembalikan jawaban.
 * Data dibaca dari Supabase memakai token user yang login (header
 * Authorization), sehingga RLS user tersebut yang berlaku. Fungsi ini
 * HANYA membaca data — tidak ada tulis ke database.
 *
 * Rate limit (T-6, audit 10 Des 2026): sebelum memanggil NVIDIA, handler
 * memanggil RPC atomik `check_chat_rate_limit` (counter per user per jam
 * di Supabase). Batas 30 panggilan per user per jam; bila tercapai,
 * kembalikan 429 dan NVIDIA TIDAK dipanggil, supaya satu akun tidak bisa
 * menghabiskan kuota/kredit NVIDIA NIM.
 *
 * Env yang dibutuhkan di Vercel (Production):
 * - NVIDIA_API_KEY        (kunci NVIDIA NIM — ditambahkan admin di dashboard)
 * - VITE_SUPABASE_URL     (sudah ada)
 * - VITE_SUPABASE_ANON_KEY (sudah ada)
 */
import { createClient } from "@supabase/supabase-js";
import { runAgentChat } from "../src/lib/aiAgent.js";
import type { ChatMessage } from "../src/lib/aiAgent.js";

// T-6: batas Tanya Agent per user (sesuai rekomendasi audit: 20-30/jam).
const CHAT_RATE_LIMIT_PER_HOUR = 30;
const CHAT_RATE_LIMIT_WINDOW_MINUTES = 60;

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  count: number;
  limit: number;
  reset_at: string | null;
}

function isRateLimitResult(v: unknown): v is RateLimitResult {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { allowed?: unknown }).allowed === "boolean" &&
    typeof (v as { count?: unknown }).count === "number" &&
    typeof (v as { limit?: unknown }).limit === "number"
  );
}

/**
 * Ambil `sub` (user id) dari JWT HANYA untuk log server. Tidak dipakai
 * untuk otorisasi apa pun — otorisasi tetap di PostgREST/RLS dan RPC
 * memakai auth.uid() dari token yang sama. Gagal decode = null, bukan error.
 */
function jwtSubjectForLog(token: string): string | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const json = JSON.parse(
      Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    ) as { sub?: unknown };
    return typeof json.sub === "string" ? json.sub : null;
  } catch {
    return null;
  }
}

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
    // T-6: rate limit 30 panggilan per user per jam (RPC atomik
    // check_chat_rate_limit — counter di Supabase, satu panggilan, tanpa
    // race antar instance serverless). Dicek SEBELUM memanggil NVIDIA.
    const { data: limitData, error: limitError } = await db.rpc(
      "check_chat_rate_limit",
      {
        p_limit: CHAT_RATE_LIMIT_PER_HOUR,
        p_window_minutes: CHAT_RATE_LIMIT_WINDOW_MINUTES,
      }
    );
    if (limitError || !isRateLimitResult(limitData)) {
      // Fail-closed: bila counter tidak bisa diperiksa, jangan pakai
      // kuota NVIDIA. Isi pesan TIDAK dicatat di log (privasi).
      console.error(
        "[api/chat] pemeriksaan batas pertanyaan gagal:",
        limitError?.message ?? "hasil rate limit tidak dikenal"
      );
      res.status(503).json({
        error: "Layanan asisten AI sedang tidak tersedia, coba lagi sebentar lagi.",
      });
      return;
    }
    if (!limitData.allowed) {
      console.warn("[api/chat] batas pertanyaan tercapai:", {
        user_id: jwtSubjectForLog(token),
        count: limitData.count,
        limit: limitData.limit,
        reset_at: limitData.reset_at,
      });
      res.status(429).json({
        error:
          "Batas pertanyaan tercapai (30 pertanyaan per jam). Coba lagi sejam lagi.",
      });
      return;
    }
    const { reply, file } = await runAgentChat({ messages, db, apiKey });
    res.status(200).json(file ? { reply, file } : { reply });
  } catch (e) {
    // R-10 (audit 10 Des 2026): jangan bocorkan detail error internal ke
    // client — pesan generik saja; detail ditulis ke log server.
    console.error("api/chat error:", e);
    res.status(500).json({ error: "Terjadi kesalahan di server." });
  }
}
