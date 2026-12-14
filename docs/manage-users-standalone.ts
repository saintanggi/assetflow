// =============================================================================
// KELOLA PENGGUNA / MANAGE-USERS (versi SATU FILE siap tempel)
// =============================================================================
// Salinan persis supabase/functions/manage-users/index.ts — bila file sumber
// berubah, salin ulang isinya ke bawah header ini.
//
// Cara deploy (manual oleh Anggi, tanpa CLI):
//   1. Supabase Dashboard → Edge Functions → Secrets: pastikan ada
//      ALLOWED_ORIGIN = https://assetflow-opal.vercel.app
//      (WAJIB. Tanpa ini fungsi membalas 500 "Konfigurasi server belum
//      lengkap" dan tidak melayani request apa pun — fail-closed, bukan
//      BOOT_ERROR. SUPABASE_URL / SUPABASE_ANON_KEY /
//      SUPABASE_SERVICE_ROLE_KEY otomatis disediakan Supabase.)
//   2. Edge Functions → fungsi "manage-users" → Edit (atau Create new
//      function bila belum ada) → hapus semua isi editor → tempel SELURUH
//      isi file ini.
//   3. Enforce JWT Verification: biarkan ON (verify JWT). Tanpa token,
//      gateway membalas 401 sebelum fungsi jalan — itu normal.
//   4. Klik Deploy → tunggu status Deployed.
//   5. Uji dari aplikasi: login Super Admin → menu Kelola Pengguna →
//      daftar akun harus tampil. Bila muncul error konfigurasi, cek lagi
//      langkah 1 dan log fungsi (Dashboard → Edge Functions →
//      manage-users → Logs) — log menyebut NAMA env yang kurang.
// =============================================================================
// Edge Function: manage-users
// Superadmin kelola akun operasional (username + password).
// Auth: hanya user dengan permission users.manage (dicek via JWT + RPC).

// Versi terpin sama seperti sync-sheets (npm: specifier didukung runtime
// Supabase Edge Functions) — jangan pakai esm.sh @2 tanpa pin: resolusi
// versi saat boot bisa berubah/gagal dan memicu BOOT_ERROR.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.117.3";

// R-11 (audit 10 Des 2026): JANGAN ada fallback "*" untuk CORS.
// S-4 (14 Des 2026): validasi env TIDAK lagi throw di top-level — throw saat
// modul dimuat membuat SEMUA request sah gagal BOOT_ERROR dan penyebabnya
// tidak terlihat dari respons. Sekarang env divalidasi lazy di handler:
// konfigurasi kurang/salah → 500 JSON terkendali (fail-closed: tanpa header
// CORS sama sekali, operasi tidak dijalankan) + log nama env yang bermasalah
// (tanpa nilai). ALLOWED_ORIGIN wajib di-set sebagai Supabase Secret,
// contoh: https://assetflow-opal.vercel.app
// (Dashboard → Edge Functions → Secrets).
interface EnvConfig {
  supabaseUrl: string;
  serviceKey: string;
  anonKey: string;
  allowedOrigin: string;
}

function loadEnv(): { env: EnvConfig } | { missing: string[] } {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
  const allowedOrigin = Deno.env.get("ALLOWED_ORIGIN")?.trim();

  const missing: string[] = [];
  if (!supabaseUrl) missing.push("SUPABASE_URL");
  if (!serviceKey) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (!anonKey) missing.push("SUPABASE_ANON_KEY");
  // Origin harus URL http(s) eksplisit satu origin — "*" atau nilai ngawur
  // diperlakukan sama seperti belum di-set (fail-closed).
  let originOk = false;
  if (allowedOrigin && allowedOrigin !== "*") {
    try {
      const u = new URL(allowedOrigin);
      originOk =
        (u.protocol === "https:" || u.hostname === "localhost") &&
        u.origin === allowedOrigin.replace(/\/$/, "");
    } catch {
      originOk = false;
    }
  }
  if (!originOk) missing.push("ALLOWED_ORIGIN");

  if (missing.length > 0) return { missing };
  return {
    env: {
      supabaseUrl: supabaseUrl!,
      serviceKey: serviceKey!,
      anonKey: anonKey!,
      allowedOrigin: allowedOrigin!.replace(/\/$/, ""),
    },
  };
}

async function writeAudit(
  admin: SupabaseClient,
  actorId: string | null,
  action: string,
  entityId: string,
  payload: Record<string, unknown>,
) {
  try {
    await admin.from("audit_logs").insert({
      actor_id: actorId,
      action,
      entity_type: "user_accounts",
      entity_id: entityId,
      new_data: payload,
    });
  } catch {
    // Jangan gagalkan operasi utama bila pencatatan audit sekunder bermasalah.
  }
}

Deno.serve(async (req) => {
  // Validasi env lazy (S-4): modul selalu berhasil dimuat; konfigurasi yang
  // kurang menghasilkan 500 JSON terkendali, bukan BOOT_ERROR. Fail-closed:
  // tanpa ALLOWED_ORIGIN yang valid tidak ada header CORS dan tidak ada
  // operasi yang dijalankan.
  const loaded = loadEnv();
  if ("missing" in loaded) {
    console.error(
      `manage-users: konfigurasi env belum lengkap/salah: ${loaded.missing.join(", ")} ` +
        "(set di Supabase Dashboard → Edge Functions → Secrets)",
    );
    return new Response(
      JSON.stringify({
        error:
          "Konfigurasi server belum lengkap (env Edge Function). " +
          "Hubungi Super Admin untuk memeriksa Secrets di Supabase Dashboard.",
      }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
  const env = loaded.env;
  const cors = {
    "Access-Control-Allow-Origin": env.allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  const admin = createClient(env.supabaseUrl, env.serviceKey, {
    auth: { persistSession: false },
  });

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    // Verifikasi JWT pemanggil.
    const authHeader = req.headers.get("authorization") ?? "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ error: "Unauthorized" }, 401);

    const caller = createClient(env.supabaseUrl, env.anonKey, {
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    const { data: perm } = await caller.rpc("has_permission", { p_code: "users.manage" });
    if (!perm) return json({ error: "Forbidden: butuh permission users.manage" }, 403);

    const { data: { user: callerUser } } = await caller.auth.getUser(jwt);

    const body = await req.json();
    const action = body.action as string;

    // --- CREATE ---
    if (action === "create") {
      const username = String(body.username ?? "").toLowerCase().trim();
      const password = String(body.password ?? "");
      const role = String(body.role ?? "");
      const display_name = String(body.display_name ?? "").trim();

      if (!/^[a-z0-9_.-]{3,30}$/.test(username))
        return json({ error: "Username 3-30 karakter: huruf kecil, angka, _ . -" }, 400);
      if (password.length < 8)
        return json({ error: "Password baru minimal 8 karakter" }, 400);
      if (!["admin_ho", "admin_gudang", "helper"].includes(role))
        return json({ error: "Role tidak valid" }, 400);
      if (!display_name)
        return json({ error: "Nama tampilan wajib diisi" }, 400);

      const email = `${username}@inventory.internal`;

      // Cek username sudah ada.
      const { data: existing } = await admin
        .from("user_accounts")
        .select("id")
        .eq("username", username)
        .maybeSingle();
      if (existing) return json({ error: "Username sudah dipakai" }, 409);

      // Buat auth user.
      const { data: created, error: cErr } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { username, full_name: display_name, display_name, role },
      });
      if (cErr) return json({ error: `Gagal buat user auth: ${cErr.message}` }, 500);

      // Simpan mapping.
      const { error: mErr } = await admin.from("user_accounts").insert({
        username,
        auth_user_id: created.user.id,
        role,
        display_name,
        is_active: true,
        created_by: callerUser?.id ?? null,
      });
      if (mErr) {
        await admin.auth.admin.deleteUser(created.user.id);
        return json({ error: `Gagal simpan akun: ${mErr.message}` }, 500);
      }

      // Sinkronkan juga ke tabel profiles (agar FK & join profiles tetap valid).
      const { data: roleRow } = await admin
        .from("roles")
        .select("id")
        .eq("name", role)
        .maybeSingle();
      const { error: pErr } = await admin.from("profiles").upsert({
        id: created.user.id,
        email,
        full_name: display_name,
        role_id: roleRow?.id ?? null,
        is_active: true,
      });
      if (pErr) {
        await admin.from("user_accounts").delete().eq("auth_user_id", created.user.id);
        await admin.auth.admin.deleteUser(created.user.id);
        return json({ error: `Gagal sinkron profil: ${pErr.message}` }, 500);
      }

      await writeAudit(admin, callerUser?.id ?? null, "USER_CREATE", created.user.id, {
        username,
        role,
        display_name,
      });

      return json({ ok: true, username });
    }

    // --- RESET PASSWORD ---
    if (action === "reset-password") {
      const username = String(body.username ?? "").toLowerCase().trim();
      const password = String(body.password ?? "");
      if (password.length < 8)
        return json({ error: "Password baru minimal 8 karakter" }, 400);

      const { data: acc } = await admin
        .from("user_accounts")
        .select("auth_user_id, role")
        .eq("username", username)
        .maybeSingle();
      if (!acc?.auth_user_id) return json({ error: "Akun tidak ditemukan" }, 404);
      if (acc.role === "super_admin") {
        return json({ error: "Password Super Admin tidak boleh direset lewat endpoint ini" }, 403);
      }
      if (callerUser?.id && acc.auth_user_id === callerUser.id) {
        return json({ error: "Gunakan menu Pengaturan untuk mengubah password Anda sendiri" }, 400);
      }

      const { error } = await admin.auth.admin.updateUserById(acc.auth_user_id, { password });
      if (error) return json({ error: error.message }, 500);

      await writeAudit(admin, callerUser?.id ?? null, "USER_RESET_PASSWORD", acc.auth_user_id, {
        username,
        role: acc.role,
      });
      return json({ ok: true });
    }

    // --- SET ACTIVE ---
    if (action === "set-active") {
      const username = String(body.username ?? "").toLowerCase().trim();
      const is_active = !!body.is_active;

      const { data: acc } = await admin
        .from("user_accounts")
        .select("auth_user_id, role")
        .eq("username", username)
        .maybeSingle();
      if (!acc?.auth_user_id) return json({ error: "Akun tidak ditemukan" }, 404);
      if (acc.role === "super_admin") {
        return json({ error: "Akun Super Admin tidak boleh dinonaktifkan lewat endpoint ini" }, 403);
      }
      if (callerUser?.id && acc.auth_user_id === callerUser.id) {
        return json({ error: "Tidak boleh menonaktifkan akun Anda sendiri" }, 400);
      }

      const { error: uErr } = await admin
        .from("user_accounts")
        .update({ is_active })
        .eq("username", username);
      if (uErr) return json({ error: `Gagal update akun: ${uErr.message}` }, 500);
      await admin.from("profiles").update({ is_active }).eq("id", acc.auth_user_id);
      // Ban/unban auth user juga.
      const { error: bErr } = await admin.auth.admin.updateUserById(acc.auth_user_id, {
        ban_duration: is_active ? "none" : "876000h",
      });
      if (bErr) return json({ error: `Gagal update status auth: ${bErr.message}` }, 500);

      await writeAudit(
        admin,
        callerUser?.id ?? null,
        is_active ? "USER_ACTIVATE" : "USER_DEACTIVATE",
        acc.auth_user_id,
        { username, role: acc.role, is_active },
      );
      return json({ ok: true });
    }

    // --- LIST ---
    if (action === "list") {
      const { data } = await admin
        .from("user_accounts")
        .select("username, role, display_name, is_active, created_at")
        .order("created_at", { ascending: false });
      return json({ ok: true, accounts: data ?? [] });
    }

    return json({ error: "Action tidak dikenal" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Internal error" }, 500);
  }
});
