#!/usr/bin/env python3
"""Verifikasi backup AssetFlow — restore uji ke database scratch lokal.

Memulihkan artefak backup ke database PostgreSQL lokal yang KOSONG
(scratch, bukan database live), lalu membandingkan jumlah baris per tabel
dan jumlah objek skema (PK/FK/UNIQUE/CHECK/indeks/trigger/policy/fungsi)
dengan database live (dibaca read-only via SELECT).

Pemakaian:
    PYTHONPATH=<user-site> python3 verify-backup.py [--sql-gz PATH] [--dump PATH]

Tanpa argumen memakai pasangan backup terbaru di backups/. Kedua artefak
bersifat opsional; yang tidak disebut dilewati. Database scratch dibuat
lalu DIHAPUS lagi setelah selesai. Butuh server PostgreSQL lokal
(postgresql-17) dengan user OS `postgres` yang bisa createdb.

Keluar 0 bila semua artefak yang diperiksa PASS, 1 bila ada yang FAIL.
Bila FAIL, alarm email dikirim ke Anggi (T-8, via scripts/backup_alert.py).
``pg_restore`` diambil dari instalasi persisten ``~/.local/pg17`` bila ada.

Catatan: server PostgreSQL lokal (untuk database scratch) TIDAK ikut
instalasi persisten — setelah ganti VM, pasang lagi dengan satu baris
(lihat docs/BACKUP_AND_RESTORE.md §4.4).
"""
import argparse
import gzip
import os
import subprocess
import sys
from pathlib import Path

import psycopg2

HERE = Path(__file__).resolve().parent
SECRETS_FILE = HERE / ".secrets" / "db-backup.env"
BACKUP_DIR = HERE / "backups"

# Role yang dirujuk policy/fungsi Supabase; dibuat NOLOGIN di scratch agar
# CREATE POLICY berhasil (di Supabase asli role ini sudah ada).
SCRATCH_ROLES = ["anon", "authenticated", "service_role", "authenticator",
                 "supabase_admin", "dashboard_user"]

# pg_restore: utamakan instalasi persisten ~/.local/pg17 (tahan ganti VM),
# lalu PATH. Env BACKUP_PG_RESTORE mengalahkan keduanya.
PERSISTENT_PG_RESTORE = Path(
    "/home/hatch/.local/pg17/usr/lib/postgresql/17/bin/pg_restore")


def find_pg_restore():
    """Cari pg_restore: env BACKUP_PG_RESTORE, instalasi persisten, PATH."""
    import shutil
    env_path = os.environ.get("BACKUP_PG_RESTORE", "").strip()
    if env_path and os.path.isfile(env_path) and os.access(env_path, os.X_OK):
        return env_path
    if PERSISTENT_PG_RESTORE.is_file() and os.access(
            PERSISTENT_PG_RESTORE, os.X_OK):
        return str(PERSISTENT_PG_RESTORE)
    return shutil.which("pg_restore") or "pg_restore"


def _send_alarm(subject, body):
    """Kirim alarm email ke Anggi; kegagalan alarm sendiri hanya dicatat."""
    try:
        sys.path.insert(0, str(HERE / "scripts"))
        from backup_alert import send_alarm  # noqa: E402
        send_alarm(subject, body)
        print(f"alarm terkirim ke Anggi: {subject}", file=sys.stderr)
    except Exception as e:  # noqa: BLE001 — alarm gagal, jangan crash
        print(f"WARNING: alarm email gagal dikirim: {e}", file=sys.stderr)


def load_secrets() -> dict:
    secrets = {}
    for line in SECRETS_FILE.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        secrets[k.strip()] = v.strip().strip('"').strip("'")
    return secrets


def live_conn(secrets):
    return psycopg2.connect(host=secrets["DB_HOST"], port=secrets.get("DB_PORT", "5432"),
                            user=secrets["DB_USER"], password=secrets["DB_PASSWORD"],
                            dbname=secrets.get("DB_NAME", "postgres"))


def live_table_counts(cur):
    cur.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")
    tables = [r[0] for r in cur.fetchall()]
    counts = {}
    for t in tables:
        cur.execute(f'SELECT count(*) FROM "public"."{t}"')
        counts[t] = cur.fetchone()[0]
    return counts


def live_schema_counts(cur):
    """Jumlah objek skema public live (patokan pembanding)."""
    out = {}
    cur.execute("""
        SELECT contype, count(*) FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace GROUP BY 1""")
    cons = dict(cur.fetchall())
    out["pk"] = cons.get("p", 0)
    out["fk"] = cons.get("f", 0)
    out["unique"] = cons.get("u", 0)
    out["check"] = cons.get("c", 0)
    cur.execute("""
        SELECT count(*) FROM pg_class i
        JOIN pg_index ix ON ix.indexrelid = i.oid
        JOIN pg_class c ON c.oid = ix.indrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT ix.indisprimary
          AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.oid)""")
    out["indexes"] = cur.fetchone()[0]
    cur.execute("""
        SELECT count(*) FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal""")
    out["triggers"] = cur.fetchone()[0]
    cur.execute("""
        SELECT count(*) FROM pg_policy p
        JOIN pg_class c ON c.oid = p.polrelid
        WHERE c.relnamespace = 'public'::regnamespace""")
    out["policies"] = cur.fetchone()[0]
    cur.execute("""
        SELECT count(*) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
            JOIN pg_extension e ON e.oid = d.refobjid
            WHERE d.objid = p.oid AND d.deptype = 'e')""")
    out["functions"] = cur.fetchone()[0]
    cur.execute("SELECT count(*) FROM supabase_migrations.schema_migrations")
    out["migrations"] = cur.fetchone()[0]
    cur.execute("""
        SELECT count(*) FROM public.audit_logs
        WHERE new_data IS NOT NULL OR old_data IS NOT NULL""")
    out["audit_jsonb_rows"] = cur.fetchone()[0]
    return out


def _run_psql_file(dbname, sql_text):
    """Jalankan SQL sebagai user postgres via file (menghindari masalah
    quoting shell untuk $$ / kutip di dalam SQL)."""
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False,
                                     dir="/tmp") as f:
        f.write(sql_text)
        path = f.name
    os.chmod(path, 0o644)  # user postgres harus bisa membaca file ini
    try:
        proc = subprocess.run(
            ["su", "postgres", "-c",
             f"psql -d {dbname} -v ON_ERROR_STOP=1 -q -f {path}"],
            capture_output=True, text=True, timeout=900)
        return proc
    finally:
        os.unlink(path)


def su_postgres(*args, input_text=None):
    """Jalankan perintah sebagai user OS postgres; kembalikan CompletedProcess."""
    cmd = ["su", "postgres", "-c", " ".join(args)]
    return subprocess.run(cmd, input=input_text, capture_output=True, text=True, timeout=900)


def scratch_db(dbname, create=True):
    if create:
        su_postgres("dropdb", "--if-exists", dbname)
        proc = su_postgres("createdb", dbname)
        if proc.returncode != 0:
            raise RuntimeError(f"createdb {dbname} gagal: {proc.stderr}")
        roles_sql = "\n".join(
            f"DO $body$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{r}') "
            f"THEN CREATE ROLE \"{r}\" NOLOGIN; END IF; END $body$;"
            for r in SCRATCH_ROLES)
        proc = _run_psql_file(dbname, roles_sql)
        if proc.returncode != 0:
            raise RuntimeError(f"buat role scratch gagal: {proc.stderr}")
        # pg_dump --schema tidak menyertakan CREATE EXTENSION; dua indeks
        # gin_trgm butuh pg_trgm, dan sejumlah default/fungsi butuh
        # pgcrypto + uuid-ossp. Di project Supabase baru, aktifkan ketiganya
        # dulu via Dashboard → Database → Extensions sebelum restore.
        proc = _run_psql_file(
            dbname,
            'CREATE EXTENSION IF NOT EXISTS "pg_trgm";\n'
            'CREATE EXTENSION IF NOT EXISTS "pgcrypto";\n'
            'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";\n')
        if proc.returncode != 0:
            raise RuntimeError(f"buat ekstensi scratch gagal: {proc.stderr}")
    else:
        su_postgres("dropdb", "--if-exists", dbname)


def _psql_query(dbname, sql_text):
    """Jalankan query baca via file; kembalikan stdout (mode -t -A)."""
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False, dir="/tmp") as f:
        f.write(sql_text)
        path = f.name
    os.chmod(path, 0o644)  # user postgres harus bisa membaca file ini
    try:
        proc = subprocess.run(
            ["su", "postgres", "-c",
             f"psql -d {dbname} -t -A -v ON_ERROR_STOP=1 -q -f {path}"],
            capture_output=True, text=True, timeout=300)
    finally:
        os.unlink(path)
    if proc.returncode != 0:
        raise RuntimeError(f"query scratch gagal: {proc.stderr[-800:]}")
    return proc.stdout


def scratch_counts(dbname):
    """Jumlah baris + objek skema di DB scratch (via psql sebagai postgres)."""
    tables_out = _psql_query(
        dbname,
        "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1;")
    tables = [ln.strip() for ln in tables_out.splitlines() if ln.strip()]
    count_sql = "\n".join(
        f"SELECT 'rows|{t}|' || count(*) FROM \"public\".\"{t}\";" for t in tables)
    rows = {}
    for line in _psql_query(dbname, count_sql).splitlines():
        parts = line.split("|")
        if len(parts) == 3 and parts[0] == "rows":
            rows[parts[1]] = int(parts[2])
    schema_sql = """
SELECT 'schema|pk|' || count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='p';
SELECT 'schema|fk|' || count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f';
SELECT 'schema|unique|' || count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='u';
SELECT 'schema|check|' || count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='c';
SELECT 'schema|indexes|' || count(*) FROM pg_class i JOIN pg_index ix ON ix.indexrelid=i.oid JOIN pg_class c ON c.oid=ix.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT ix.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid=i.oid);
SELECT 'schema|triggers|' || count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal;
SELECT 'schema|policies|' || count(*) FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE c.relnamespace='public'::regnamespace;
SELECT 'schema|functions|' || count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind IN ('f','p') AND NOT EXISTS (SELECT 1 FROM pg_depend d JOIN pg_extension e ON e.oid=d.refobjid WHERE d.objid=p.oid AND d.deptype='e');
SELECT 'schema|migrations|' || count(*) FROM supabase_migrations.schema_migrations;
SELECT 'schema|audit_jsonb_rows|' || count(*) FROM public.audit_logs WHERE new_data IS NOT NULL OR old_data IS NOT NULL;
"""
    schema = {}
    for line in _psql_query(dbname, schema_sql).splitlines():
        parts = line.split("|")
        if len(parts) == 3 and parts[0] == "schema":
            schema[parts[1]] = int(parts[2])
    return rows, schema


def compare(name, live_rows, live_schema, scr_rows, scr_schema, log):
    ok = True
    mism_rows = [(t, live_rows.get(t), scr_rows.get(t))
                 for t in sorted(set(live_rows) | set(scr_rows))
                 if live_rows.get(t) != scr_rows.get(t)]
    mism_schema = [(k, live_schema.get(k), scr_schema.get(k))
                   for k in sorted(set(live_schema) | set(scr_schema))
                   if live_schema.get(k) != scr_schema.get(k)]
    total_live = sum(live_rows.values())
    total_scr = sum(scr_rows.values())
    log.append(f"[{name}] baris: live {total_live} vs scratch {total_scr} "
               f"({len(live_rows)} tabel)")
    if mism_rows:
        ok = False
        for t, a, b in mism_rows:
            log.append(f"  BARIS BEDA {t}: live={a} scratch={b}")
    else:
        log.append("  baris per tabel: SAMA semua")
    if mism_schema:
        ok = False
        for k, a, b in mism_schema:
            log.append(f"  SKEMA BEDA {k}: live={a} scratch={b}")
    else:
        log.append(f"  objek skema: SAMA semua {live_schema}")
    return ok


def newest_backup(suffix):
    files = sorted(BACKUP_DIR.glob(f"assetflow-*{suffix}"))
    return files[-1] if files else None


def main():
    ap = argparse.ArgumentParser(description="Verifikasi restore backup AssetFlow ke DB scratch.")
    ap.add_argument("--sql-gz", default=None, help="path .sql.gz (default: terbaru di backups/)")
    ap.add_argument("--dump", default=None, help="path .dump (default: terbaru di backups/)")
    ap.add_argument("--skip-sql", action="store_true")
    ap.add_argument("--skip-dump", action="store_true")
    args = ap.parse_args()

    sql_gz = Path(args.sql_gz) if args.sql_gz else (None if args.skip_sql else newest_backup(".sql.gz"))
    dump = Path(args.dump) if args.dump else (None if args.skip_dump else newest_backup(".dump"))
    if sql_gz is None and dump is None:
        print("Tidak ada artefak untuk diverifikasi.", file=sys.stderr)
        return 2

    secrets = load_secrets()
    log = []
    overall_ok = True

    conn = live_conn(secrets)
    try:
        with conn.cursor() as cur:
            live_rows = live_table_counts(cur)
            live_schema = live_schema_counts(cur)
    finally:
        conn.close()
    log.append(f"Live (read-only): {sum(live_rows.values())} baris, "
               f"{len(live_rows)} tabel public; skema {live_schema}")

    # --- Artefak 1: dump SQL manual (.sql.gz) -------------------------
    if sql_gz is not None:
        dbname = "assetflow_verify_sql"
        print(f"== Verifikasi SQL: {sql_gz} -> scratch {dbname} ==")
        try:
            scratch_db(dbname, create=True)
            # Dump SQL manual hanya mencakup skema public, tapi dua FK
            # merujuk auth.users (profiles.id, qr_label_batches.created_by)
            # dan fungsi resolve_login_email (LANGUAGE sql, divalidasi saat
            # CREATE) membaca auth.users.email. Di project Supabase tujuan
            # tabel itu sudah ada; di scratch dibuatkan stub yang meniru
            # kolom aslinya dan diisi id user live (read-only) agar validasi
            # FK terhadap data profiles lolos.
            with live_conn(secrets) as lconn:
                with lconn.cursor() as lcur:
                    lcur.execute("SELECT id FROM auth.users")
                    auth_ids = [str(r[0]) for r in lcur.fetchall()]
                    lcur.execute("""
                        SELECT a.attname,
                               pg_catalog.format_type(a.atttypid, a.atttypmod)
                        FROM pg_catalog.pg_attribute a
                        WHERE a.attrelid = 'auth.users'::regclass
                          AND a.attnum > 0 AND NOT a.attisdropped
                        ORDER BY a.attnum""")
                    auth_cols = lcur.fetchall()
            col_defs = ", ".join(
                f'"{name}" {ftype}' + (" PRIMARY KEY" if name == "id" else "")
                for name, ftype in auth_cols)
            stub_sql = ("CREATE SCHEMA IF NOT EXISTS auth;\n"
                        f"CREATE TABLE IF NOT EXISTS auth.users ({col_defs});\n"
                        # Helper auth.* bawaan Supabase; dipakai fungsi SQL
                        # (is_service_role) dan ekspresi policy RLS. Stub
                        # scratch-only — di Supabase asli sudah ada.
                        "CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid "
                        "LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;\n"
                        "CREATE OR REPLACE FUNCTION auth.role() RETURNS text "
                        "LANGUAGE sql STABLE AS $$ SELECT 'authenticated' $$;\n"
                        "CREATE OR REPLACE FUNCTION auth.email() RETURNS text "
                        "LANGUAGE sql STABLE AS $$ SELECT NULL::text $$;\n"
                        "CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb "
                        "LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;\n")
            if auth_ids:
                vals = ", ".join(f"('{i}')" for i in auth_ids)
                stub_sql += f"INSERT INTO auth.users (id) VALUES {vals} " \
                            f"ON CONFLICT (id) DO NOTHING;\n"
            proc = _run_psql_file(dbname, stub_sql)
            if proc.returncode != 0:
                raise RuntimeError(f"stub auth.users gagal: {proc.stderr}")
            with gzip.open(sql_gz, "rt", encoding="utf-8") as f:
                sql_text = f.read()
            proc = _run_psql_file(dbname, sql_text)
            if proc.returncode != 0:
                tail = (proc.stderr or "")[-1500:]
                log.append(f"[sql] RESTORE GAGAL (psql exit {proc.returncode}):\n{tail}")
                overall_ok = False
            else:
                scr_rows, scr_schema = scratch_counts(dbname)
                if not compare("sql", live_rows, live_schema, scr_rows, scr_schema, log):
                    overall_ok = False
        except Exception as e:
            log.append(f"[sql] ERROR: {e}")
            overall_ok = False
        finally:
            scratch_db(dbname, create=False)

    # --- Artefak 2: pg_dump custom format (.dump) ----------------------
    if dump is not None:
        dbname = "assetflow_verify_dump"
        print(f"== Verifikasi pg_dump: {dump} -> scratch {dbname} ==")
        try:
            proc = subprocess.run([find_pg_restore(), "--list", str(dump)],
                                  capture_output=True, text=True, timeout=120)
            if proc.returncode != 0:
                log.append(f"[dump] pg_restore --list GAGAL: {proc.stderr[-800:]}")
                overall_ok = False
            else:
                entries = [ln for ln in proc.stdout.splitlines() if ln.strip()]
                log.append(f"[dump] pg_restore --list: {len(entries)} entri")
                # pg_restore jalan sebagai user postgres: salin .dump ke /tmp
                # dengan mode terbaca agar bisa dibuka (file asli milik root).
                import shutil as _shutil
                import tempfile as _tempfile
                tmp_dump = _tempfile.NamedTemporaryFile(
                    suffix=".dump", delete=False, dir="/tmp")
                tmp_dump.close()
                _shutil.copyfile(str(dump), tmp_dump.name)
                os.chmod(tmp_dump.name, 0o644)
                scratch_db(dbname, create=True)
                # Tanpa --clean: DROP SCHEMA public dari --clean gagal karena
                # ekstensi scratch (pg_trgm/dll.) bergantung pada skema public.
                # Satu-satunya error yang ditoleransi adalah "schema public
                # already exists" (jinak di DB kosong); error lain = FAIL.
                # Kecocokan baris + objek skema sesudahnya tetap dicek.
                # Sengaja pakai pg_restore SISTEM (PATH user postgres),
                # bukan instalasi persisten: home dir mode 2770 tidak bisa
                # dilewati user postgres, jadi binary persisten di
                # ~/.local/pg17 tidak bisa dieksekusi olehnya. Bila pg_restore
                # sistem hilang (pasca ganti VM), pasang lagi postgresql-17
                # (lihat docs §4.4) — server scratch-nya pun butuh itu.
                proc = subprocess.run(
                    ["su", "postgres", "-c",
                     "pg_restore --no-owner --no-privileges "
                     f"-d {dbname} {tmp_dump.name}"],
                    capture_output=True, text=True, timeout=900)
                os.unlink(tmp_dump.name)
                err_lines = [ln for ln in (proc.stderr or "").splitlines()
                             if "ERROR:" in ln]
                fatal = [ln for ln in err_lines
                         if 'schema "public" already exists' not in ln]
                if fatal:
                    log.append("[dump] RESTORE GAGAL (pg_restore exit "
                               f"{proc.returncode}):\n" +
                               "\n".join(fatal)[:1500])
                    overall_ok = False
                elif proc.returncode != 0 and not err_lines:
                    log.append("[dump] RESTORE GAGAL (pg_restore exit "
                               f"{proc.returncode}):\n{(proc.stderr or '')[-1500:]}")
                    overall_ok = False
                else:
                    if err_lines:
                        log.append("[dump] peringatan jinak saat restore: "
                                   + "; ".join(err_lines)[:300])
                    scr_rows, scr_schema = scratch_counts(dbname)
                    if not compare("dump", live_rows, live_schema, scr_rows, scr_schema, log):
                        overall_ok = False
        except Exception as e:
            log.append(f"[dump] ERROR: {e}")
            overall_ok = False
        finally:
            scratch_db(dbname, create=False)

    print("\n".join(log))
    print("HASIL:", "PASS — semua artefak terbukti bisa dipulihkan"
          if overall_ok else "FAIL — lihat perbedaan di atas")
    if not overall_ok:
        # Alarm ke Anggi (T-8): uji restore berkala yang FAIL harus ketahuan,
        # bukan diam-diam basi seperti backup yang gagal dulu.
        detail = "\n".join(log[-30:])
        _send_alarm(
            "[AssetFlow] Uji restore backup GAGAL",
            "verify-backup.py: uji restore berkala ke database scratch "
            "GAGAL.\n\n"
            f"{detail}\n\n"
            "Backup terakhir BELUM TERBUKTI bisa dipulihkan. Periksa log di "
            "atas dan jalankan ulang verify-backup.py setelah perbaikan.")
    return 0 if overall_ok else 1


if __name__ == "__main__":
    sys.exit(main())
