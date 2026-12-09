/**
 * Inti agent AI AssetFlow — logika murni (tanpa DOM, tanpa kredensial).
 *
 * Dipakai oleh Vercel serverless function `api/chat.ts` dan di-unit-test
 * dari file ini. HANYA query SELECT ke Supabase; tidak ada INSERT / UPDATE
 * / DELETE / RPC tulis di mana pun di fitur ini. Kunci API dibaca oleh
 * pemanggil (dari env), tidak pernah disimpan di sini.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildSearchPattern } from "./format.js";
import { chunkArray, fetchAllPages } from "./supabasePagination.js";

export const NIM_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
export const NIM_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";

const MAX_TOOL_ROUNDS = 3;
const MAX_HISTORY = 10;
const NIM_TIMEOUT_MS = 60_000;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export const SYSTEM_PROMPT = `Kamu adalah asisten gudang untuk aplikasi AssetFlow (Inventory Warehouse). Kamu membantu staf gudang menjawab pertanyaan seputar data gudang: stok barang, barang keluar/masuk, dan laporan bulanan.

Aturan yang WAJIB kamu ikuti:
- Jawab HANYA berdasarkan hasil tool yang diberikan. Jangan mengarang angka, nama barang, tanggal, gerai, atau nomor tiket.
- Jika tool tidak menemukan data, katakan dengan jelas bahwa data tidak ditemukan, lalu sarankan apa yang bisa dicoba (misalnya ejaan nama barang lain atau rentang tanggal lain).
- Sebutkan sumber angka bila relevan: tanggal, gerai, nomor tiket/dokumen.
- Jawab singkat, jelas, dalam Bahasa Indonesia. Gunakan poin-poin bila perlu.
- Kamu hanya boleh MEMBACA data. Kamu tidak bisa mengubah stok, membuat, atau menghapus data apa pun.
- Jika pertanyaan di luar data gudang, jawab singkat bahwa kamu hanya bisa membantu seputar data AssetFlow.`;

/** Prompt sistem + tanggal hari ini (Asia/Jakarta) supaya "kemarin" / "bulan ini" bisa dihitung. */
export function buildSystemPrompt(todayId: string): string {
  return `${SYSTEM_PROMPT}\n\nHari ini: ${todayId} (Asia/Jakarta).`;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export const AI_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "cari_stok",
      description:
        "Cari stok barang berdasarkan nama (toleran terhadap huruf kapital, spasi, dan underscore). Mengembalikan stok Baru/Retur/Unready, buffer (stok minimum), dan status AMAN/KRITIS/HABIS.",
      parameters: {
        type: "object",
        properties: {
          nama_barang: {
            type: "string",
            description: "Nama barang yang dicari, contoh: 'Speaker PC'.",
          },
        },
        required: ["nama_barang"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "barang_keluar",
      description:
        "Daftar barang keluar (pengiriman) pada rentang tanggal. Bila gerai diisi, hanya baris dari gerai tersebut. Bila tanggal tidak diisi, dipakai hari kemarin.",
      parameters: {
        type: "object",
        properties: {
          tanggal_mulai: {
            type: "string",
            description: "Tanggal awal rentang, format YYYY-MM-DD.",
          },
          tanggal_selesai: {
            type: "string",
            description: "Tanggal akhir rentang, format YYYY-MM-DD.",
          },
          gerai: {
            type: "string",
            description: "Nama gerai (opsional), contoh: 'SiCepat Ekspres Bekasi Selatan LM'.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "laporan_bulanan",
      description:
        "Ringkasan satu bulan: total barang masuk, total barang keluar, jumlah tiket selesai, dan 5 barang terbanyak keluar.",
      parameters: {
        type: "object",
        properties: {
          bulan: {
            type: "string",
            description: "Bulan yang diringkas, format YYYY-MM, contoh: '2026-11'.",
          },
        },
        required: ["bulan"],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Util tanggal (format YYYY-MM-DD, zona Asia/Jakarta)
// ---------------------------------------------------------------------------

export function isValidDateId(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function isValidMonthId(value: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(value)) return false;
  const month = Number(value.slice(5, 7));
  return month >= 1 && month <= 12;
}

/** Tanggal hari ini menurut Asia/Jakarta, format YYYY-MM-DD. */
export function todayJakartaId(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function dayBefore(dateId: string): string {
  const d = new Date(`${dateId}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function nextMonthFirst(monthId: string): string {
  const year = Number(monthId.slice(0, 4));
  const month = Number(monthId.slice(5, 7));
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  return `${next}-01`;
}

// ---------------------------------------------------------------------------
// Tool 1 — cari_stok
// ---------------------------------------------------------------------------

interface ItemRow {
  id: string;
  sku: string;
  name: string;
  min_stock: number | null;
}

interface BalanceRow {
  item_id: string;
  qty: number | string;
  locations: { code: string } | { code: string }[] | null;
}

function locationCodeOf(loc: BalanceRow["locations"]): string {
  if (!loc) return "";
  return (Array.isArray(loc) ? loc[0]?.code : loc.code) ?? "";
}

export async function toolCariStok(
  db: SupabaseClient,
  args: { nama_barang: string }
): Promise<string> {
  const query = (args.nama_barang ?? "").trim();
  if (!query) {
    return "Nama barang kosong. Sebutkan nama barang yang dicari, contoh: 'Speaker PC'.";
  }
  const { data: items, error } = await db
    .from("inventory_items")
    .select("id, sku, name, min_stock")
    .eq("is_active", true)
    .ilike("name", buildSearchPattern(query))
    .limit(5);
  if (error) return `Gagal mencari barang: ${error.message}`;
  if (!items || items.length === 0) {
    return `Tidak ditemukan barang dengan nama yang mirip "${query}". Coba ejaan lain atau nama yang lebih umum.`;
  }
  const rows = items as ItemRow[];
  const ids = rows.map((i) => i.id);
  const { data: balances, error: balError } = await db
    .from("inventory_balances")
    .select("item_id, qty, locations(code)")
    .in("item_id", ids);
  if (balError) return `Gagal mengambil stok barang: ${balError.message}`;

  const byItem = new Map<string, { baru: number; retur: number; unready: number }>();
  for (const b of (balances ?? []) as BalanceRow[]) {
    const code = locationCodeOf(b.locations).toUpperCase();
    const slot = byItem.get(b.item_id) ?? { baru: 0, retur: 0, unready: 0 };
    const qty = Number(b.qty) || 0;
    if (code.endsWith("-BARU")) slot.baru += qty;
    else if (code.endsWith("-RETUR")) slot.retur += qty;
    else if (code.endsWith("-UNREADY")) slot.unready += qty;
    byItem.set(b.item_id, slot);
  }

  const hasil = rows.map((item) => {
    const s = byItem.get(item.id) ?? { baru: 0, retur: 0, unready: 0 };
    const total = s.baru + s.retur + s.unready;
    const buffer = item.min_stock ?? 0;
    const status =
      buffer > 0 && total === 0 ? "HABIS" : buffer > 0 && total < buffer ? "KRITIS" : "AMAN";
    return {
      nama: item.name,
      sku: item.sku,
      stok_baru: s.baru,
      stok_retur: s.retur,
      stok_unready: s.unready,
      total,
      buffer,
      status,
    };
  });
  return JSON.stringify({ kata_kunci: query, ditemukan: hasil.length, hasil });
}

// ---------------------------------------------------------------------------
// Tool 2 — barang_keluar
// ---------------------------------------------------------------------------

interface LedgerOutRow {
  item_id: string;
  qty_change: number | string;
  transaction_id: string;
  inventory_transactions:
    | { doc_number: string; transaction_date: string; type: string; reference: string | null }
    | { doc_number: string; transaction_date: string; type: string; reference: string | null }[];
  inventory_items: { sku: string; name: string } | { sku: string; name: string }[];
}

function firstOf<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null;
  return Array.isArray(value) ? value[0] ?? null : value;
}

export async function toolBarangKeluar(
  db: SupabaseClient,
  args: { tanggal_mulai?: string; tanggal_selesai?: string; gerai?: string; todayId?: string }
): Promise<string> {
  const today = args.todayId ?? todayJakartaId();
  let mulai = (args.tanggal_mulai ?? "").trim();
  let selesai = (args.tanggal_selesai ?? "").trim();
  if (!mulai && !selesai) {
    mulai = dayBefore(today);
    selesai = mulai;
  } else if (mulai && !selesai) {
    selesai = mulai;
  } else if (!mulai && selesai) {
    mulai = selesai;
  }
  if (!isValidDateId(mulai) || !isValidDateId(selesai)) {
    return "Tanggal tidak valid. Pakai format YYYY-MM-DD, contoh: tanggal_mulai '2026-12-08', tanggal_selesai '2026-12-08'.";
  }
  if (mulai > selesai) {
    return `Rentang tanggal terbalik: tanggal_mulai (${mulai}) lebih besar dari tanggal_selesai (${selesai}).`;
  }
  const geraiFilter = (args.gerai ?? "").trim().toLowerCase();

  let rows: LedgerOutRow[];
  try {
    rows = await fetchAllPages<LedgerOutRow>(
      (from, to) =>
        db
          .from("inventory_ledger")
          .select(
            "item_id, qty_change, transaction_id, " +
              "inventory_transactions!inner(doc_number, transaction_date, type, reference), " +
              "inventory_items!inner(sku, name)"
          )
          .eq("inventory_transactions.type", "out")
          .gte("inventory_transactions.transaction_date", mulai)
          .lte("inventory_transactions.transaction_date", selesai)
          .order("created_at", { ascending: true })
          .range(from, to),
      { maxRows: 5000 }
    );
  } catch (e) {
    return `Gagal mengambil barang keluar: ${e instanceof Error ? e.message : "kesalahan tidak dikenal"}.`;
  }

  // Gerai + tiket per baris (pola yang sama dengan halaman Log Transaksi).
  const txIds = [...new Set(rows.map((r) => r.transaction_id))];
  const geraiByKey = new Map<string, string>();
  const reqNums = new Set<string>();
  const refByTx = new Map<string, string>();
  for (const r of rows) {
    const tx = firstOf(r.inventory_transactions);
    if (!tx) continue;
    refByTx.set(r.transaction_id, tx.reference ?? "");
    const m = tx.reference?.match(/REQ-KIRIM\/(REQ-[\w-]+)/);
    if (m) reqNums.add(m[1]);
  }
  try {
    for (const batch of chunkArray(txIds, 100)) {
      const { data, error } = await db
        .from("inventory_transaction_items")
        .select("transaction_id, item_id, gerai")
        .in("transaction_id", batch);
      if (error) throw new Error(error.message);
      for (const t of (data ?? []) as { transaction_id: string; item_id: string; gerai: string | null }[]) {
        geraiByKey.set(`${t.transaction_id}|${t.item_id}`, t.gerai ?? "");
      }
    }
    const ticketByReq = new Map<string, string>();
    for (const batch of chunkArray([...reqNums], 100)) {
      const { data, error } = await db
        .from("requests")
        .select("request_number, ticket_no")
        .in("request_number", batch);
      if (error) throw new Error(error.message);
      for (const q of (data ?? []) as { request_number: string; ticket_no: string }[]) {
        ticketByReq.set(q.request_number, q.ticket_no);
      }
    }
    const mapped = rows
      .map((r) => {
        const tx = firstOf(r.inventory_transactions);
        const item = firstOf(r.inventory_items);
        if (!tx || !item) return null;
        const m = refByTx.get(r.transaction_id)?.match(/REQ-KIRIM\/(REQ-[\w-]+)/);
        return {
          tanggal: tx.transaction_date,
          tiket: m ? ticketByReq.get(m[1]) ?? m[1] : "",
          dokumen: tx.doc_number,
          barang: item.name,
          sku: item.sku,
          qty: Math.abs(Number(r.qty_change) || 0),
          gerai: geraiByKey.get(`${r.transaction_id}|${r.item_id}`) ?? "",
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .filter((r) => !geraiFilter || r.gerai.toLowerCase().includes(geraiFilter));
    mapped.sort((a, b) => a.tanggal.localeCompare(b.tanggal) || a.dokumen.localeCompare(b.dokumen));
    const totalQty = mapped.reduce((s, r) => s + r.qty, 0);
    return JSON.stringify({
      rentang: `${mulai} s.d. ${selesai}`,
      gerai: geraiFilter || "(semua gerai)",
      total_baris: mapped.length,
      total_qty_keluar: totalQty,
      ditampilkan: Math.min(mapped.length, 50),
      baris: mapped.slice(0, 50),
    });
  } catch (e) {
    return `Gagal mengambil detail barang keluar: ${e instanceof Error ? e.message : "kesalahan tidak dikenal"}.`;
  }
}

// ---------------------------------------------------------------------------
// Tool 3 — laporan_bulanan
// ---------------------------------------------------------------------------

interface MonthTxRow {
  id: string;
  type: string;
}

interface MonthLedgerRow {
  transaction_id: string;
  item_id: string;
  qty_change: number | string;
}

export async function toolLaporanBulanan(
  db: SupabaseClient,
  args: { bulan: string }
): Promise<string> {
  const bulan = (args.bulan ?? "").trim();
  if (!isValidMonthId(bulan)) {
    return "Bulan tidak valid. Pakai format YYYY-MM, contoh: '2026-11'.";
  }
  const first = `${bulan}-01`;
  const nextFirst = nextMonthFirst(bulan);
  try {
    const monthTx = await fetchAllPages<MonthTxRow>((from, to) =>
      db
        .from("inventory_transactions")
        .select("id, type")
        .gte("transaction_date", first)
        .lt("transaction_date", nextFirst)
        .range(from, to)
    );
    const txType = new Map(monthTx.map((t) => [t.id, t.type]));
    const txIds = monthTx.map((t) => t.id);
    let masuk = 0;
    let keluar = 0;
    const outByItem = new Map<string, number>();
    for (const batch of chunkArray(txIds, 100)) {
      const { data, error } = await db
        .from("inventory_ledger")
        .select("transaction_id, item_id, qty_change")
        .in("transaction_id", batch);
      if (error) throw new Error(error.message);
      for (const row of (data ?? []) as MonthLedgerRow[]) {
        const type = txType.get(row.transaction_id);
        const q = Number(row.qty_change) || 0;
        if (type === "in") masuk += q;
        else if (type === "out") {
          keluar -= q;
          outByItem.set(row.item_id, (outByItem.get(row.item_id) ?? 0) + -q);
        }
      }
    }
    const topIds = [...outByItem.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id]) => id);
    const names = new Map<string, { name: string; sku: string }>();
    if (topIds.length > 0) {
      const { data, error } = await db.from("inventory_items").select("id, sku, name").in("id", topIds);
      if (error) throw new Error(error.message);
      for (const it of (data ?? []) as { id: string; sku: string; name: string }[]) {
        names.set(it.id, { name: it.name, sku: it.sku });
      }
    }
    const { count, error: reqError } = await db
      .from("requests")
      .select("id", { count: "exact", head: true })
      .eq("status", "selesai")
      .gte("request_date", first)
      .lt("request_date", nextFirst);
    if (reqError) throw new Error(reqError.message);

    return JSON.stringify({
      bulan,
      barang_masuk: masuk,
      barang_keluar: keluar,
      tiket_selesai: count ?? 0,
      barang_keluar_terbanyak: topIds.map((id) => ({
        barang: names.get(id)?.name ?? id,
        sku: names.get(id)?.sku ?? "",
        qty: outByItem.get(id) ?? 0,
      })),
    });
  } catch (e) {
    return `Gagal menyusun laporan bulanan: ${e instanceof Error ? e.message : "kesalahan tidak dikenal"}.`;
  }
}

// ---------------------------------------------------------------------------
// Putaran chat dengan NIM (OpenAI-compatible) + function calling
// ---------------------------------------------------------------------------

interface NimFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

type NimFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<NimFetchResponse>;

interface ToolCall {
  id: string;
  name: string;
  args: string;
}

function parseNimMessage(data: unknown): { content: string; toolCalls: ToolCall[] } | null {
  if (typeof data !== "object" || data === null) return null;
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return null;
  const m = message as { content?: unknown; tool_calls?: unknown };
  const content = typeof m.content === "string" ? m.content : "";
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      if (typeof tc !== "object" || tc === null) continue;
      const t = tc as { id?: unknown; function?: unknown };
      const fn = t.function as { name?: unknown; arguments?: unknown } | undefined;
      if (
        typeof t.id === "string" &&
        fn &&
        typeof fn.name === "string" &&
        typeof fn.arguments === "string"
      ) {
        toolCalls.push({ id: t.id, name: fn.name, args: fn.arguments });
      }
    }
  }
  return { content, toolCalls };
}

async function runTool(db: SupabaseClient, name: string, argsJson: string): Promise<string> {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return "Argumen tool tidak valid (bukan objek JSON).";
    }
    args = parsed as Record<string, unknown>;
  } catch {
    return "Argumen tool tidak valid (bukan JSON).";
  }
  try {
    switch (name) {
      case "cari_stok":
        return await toolCariStok(db, { nama_barang: String(args.nama_barang ?? "") });
      case "barang_keluar":
        return await toolBarangKeluar(db, {
          tanggal_mulai: typeof args.tanggal_mulai === "string" ? args.tanggal_mulai : undefined,
          tanggal_selesai:
            typeof args.tanggal_selesai === "string" ? args.tanggal_selesai : undefined,
          gerai: typeof args.gerai === "string" ? args.gerai : undefined,
        });
      case "laporan_bulanan":
        return await toolLaporanBulanan(db, { bulan: String(args.bulan ?? "") });
      default:
        return `Tool "${name}" tidak dikenal.`;
    }
  } catch (e) {
    return `Tool ${name} gagal: ${e instanceof Error ? e.message : "kesalahan tidak dikenal"}.`;
  }
}

async function callNim(
  fetchImpl: NimFetch,
  apiKey: string,
  nimMessages: Array<Record<string, unknown>>
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NIM_TIMEOUT_MS);
  try {
    const res = await fetchImpl(NIM_CHAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: NIM_MODEL,
        messages: nimMessages,
        tools: AI_TOOLS,
        tool_choice: "auto",
        temperature: 0.2,
        max_tokens: 1024,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          error: "Kunci API AI ditolak oleh NVIDIA. Periksa kembali NVIDIA_API_KEY di Vercel.",
        };
      }
      if (res.status === 402 || res.status === 429) {
        return {
          ok: false,
          error: "Kredit AI habis atau permintaan dibatasi sementara. Coba lagi beberapa saat lagi.",
        };
      }
      return {
        ok: false,
        error: `Layanan AI tidak merespons (status ${res.status}). Coba lagi beberapa saat lagi.`,
      };
    }
    return { ok: true, data: await res.json() };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      return { ok: false, error: "Permintaan ke AI kehabisan waktu (60 detik). Coba lagi." };
    }
    return { ok: false, error: "Tidak dapat terhubung ke layanan AI. Periksa koneksi lalu coba lagi." };
  } finally {
    clearTimeout(timer);
  }
}

export async function runAgentChat(input: {
  messages: ChatMessage[];
  db: SupabaseClient;
  apiKey: string | undefined;
  fetchImpl?: NimFetch;
  todayId?: string;
}): Promise<{ reply: string }> {
  const { messages, db, apiKey } = input;
  if (!apiKey) {
    return {
      reply:
        "Maaf, kunci API AI belum dipasang di Vercel (env NVIDIA_API_KEY). Minta admin menambahkan kunci tersebut di dashboard Vercel, lalu coba lagi.",
    };
  }
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as unknown as NimFetch);
  const todayId = input.todayId ?? todayJakartaId();
  const history = messages
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  const nimMessages: Array<Record<string, unknown>> = [
    { role: "system", content: buildSystemPrompt(todayId) },
    ...history,
  ];

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const result = await callNim(fetchImpl, apiKey, nimMessages);
    if (!result.ok) return { reply: result.error };
    const parsed = parseNimMessage(result.data);
    if (!parsed) {
      return { reply: "Maaf, saya tidak mendapatkan jawaban yang bisa dibaca dari AI. Coba lagi." };
    }
    if (parsed.toolCalls.length === 0) {
      return { reply: parsed.content || "Maaf, saya tidak mendapatkan jawaban dari AI. Coba lagi." };
    }
    if (round === MAX_TOOL_ROUNDS) {
      return {
        reply:
          "Permintaanmu terlalu rumit untuk dijawab sekaligus. Coba sederhanakan pertanyaan atau bagi menjadi beberapa pertanyaan.",
      };
    }
    const assistantMessage: Record<string, unknown> = {
      role: "assistant",
      content: parsed.content,
      tool_calls: parsed.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.args },
      })),
    };
    nimMessages.push(assistantMessage);
    for (const tc of parsed.toolCalls) {
      const toolResult = await runTool(db, tc.name, tc.args);
      nimMessages.push({ role: "tool", tool_call_id: tc.id, content: toolResult });
    }
  }
  return { reply: "Maaf, saya tidak mendapatkan jawaban dari AI. Coba lagi." };
}
