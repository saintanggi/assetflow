#!/usr/bin/env python3
"""Backup otomatis database AssetFlow (Supabase) — mingguan.

Membaca kredensial dari .secrets/db-backup.env (mode 600, gitignored),
lalu menghasilkan DUA artefak di backups/:

1. ``assetflow-<stamp>.dump`` — dump format custom dari ``pg_dump`` asli
   (bila binary pg_dump tersedia dan versinya >= versi server). Mencakup
   skema lengkap ``public`` + ``auth`` + ``storage`` + ``supabase_migrations``
   (PK/FK/UNIQUE/indeks/trigger/RLS/fungsi) beserta datanya. Restore dengan
   ``pg_restore``. Ini artefak utama (perbaikan K-2).
2. ``assetflow-<stamp>.sql.gz`` — dump SQL manual via psycopg2 (fallback
   yang selalu dihasilkan, juga bila pg_dump tidak tersedia/gagal):
   CREATE TABLE + INSERT per tabel skema public, PLUS dump DDL lengkap
   (sequence, PK/FK/UNIQUE/CHECK, indeks, fungsi RPC, trigger, RLS policy)
   dan isi tabel ``supabase_migrations.schema_migrations``. Nilai jsonb
   diserialisasi dengan ``json.dumps`` sehingga valid saat restore
   (perbaikan K-1).

Antarmuka cron tidak berubah: tanpa argumen, menulis ke backups/,
retensi KEEP=4 pasangan terakhir (``.dump`` + ``.sql.gz`` dengan stamp
yang sama dihapus bersama).

Tambahan T-7/T-8/T-9 (Des 2026):
- ``pg_dump``/``pg_restore``/``psql`` diambil dari instalasi persisten
  ``/home/hatch/.local/pg17`` (tahan ganti VM) bila ada — lihat
  ``find_pg_dump()`` dan docs/BACKUP_AND_RESTORE.md §4.4.
- Cek integritas pasca-backup: ``.sql.gz`` dibuka, INSERT per tabel
  dihitung dan dibandingkan dengan laporan backup sebelumnya
  (``backups/last-backup-report.json``); bila integritas gagal, kirim
  alarm email ke Anggi (``scripts/backup_alert.py``, SMTP Gmail yang
  sama dengan email stok harian) dan keluar 1.
- Salinan kedua di ``~/workspace/assetflow-backups-second/`` (di luar
  repo) + retensi bulanan ``backups/monthly/`` (1 pasangan per bulan,
  12 bulan). JUJUR: salinan kedua masih di VM yang sama — TIDAK
  melindungi dari kehilangan home dir; unduh ke laptop tetap perlu
  (langkah manual di docs).

Jadwal: cron mingguan (Senin 03:47 WIB).
"""
import glob
import gzip
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import date, datetime, time, timezone, timedelta
from decimal import Decimal
from pathlib import Path
from uuid import UUID

import psycopg2

HERE = Path(__file__).resolve().parent
SECRETS_FILE = HERE / ".secrets" / "db-backup.env"
BACKUP_DIR = HERE / "backups"
KEEP = 4

# Salinan kedua (T-9): di luar repo, masih di VM yang sama. BUKAN
# perlindungan dari kehilangan home dir — lihat docs (langkah manual
# unduh ke laptop). Bisa diubah lewat env BACKUP_SECOND_DIR.
SECOND_BACKUP_DIR = Path(os.environ.get(
    "BACKUP_SECOND_DIR",
    str(Path.home() / "workspace" / "assetflow-backups-second")))
MONTHLY_KEEP = 12  # simpan 1 pasangan per bulan selama 12 bulan (T-9)
REPORT_FILE = BACKUP_DIR / "last-backup-report.json"

# Instalasi PostgreSQL client persisten (tahan ganti VM): hasil
# `apt-get download postgresql-client-17 libpq5` + `dpkg-deb -x` ke
# ~/.local/pg17 — lihat docs/BACKUP_AND_RESTORE.md §4.4. Env
# BACKUP_PG17_DIR mengubah lokasinya.
PERSISTENT_PG_DIR = Path(os.environ.get(
    "BACKUP_PG17_DIR", "/home/hatch/.local/pg17"))
PERSISTENT_PG_DUMP = (PERSISTENT_PG_DIR / "usr" / "lib" / "postgresql"
                      / "17" / "bin" / "pg_dump")
PERSISTENT_PG_LIB = PERSISTENT_PG_DIR / "usr" / "lib" / "x86_64-linux-gnu"

# Skema yang dicakup pg_dump (artefak utama). auth/storage hanya berisi
# metadata + data akun; file foto Storage TIDAK ikut (lihat T-7 di audit).
PG_DUMP_SCHEMAS = ["public", "auth", "storage", "supabase_migrations"]

# Ekstensi yang dibuat ulang di dump SQL manual. Hanya yang memang dipakai
# objek skema public dan tersedia di PostgreSQL standar / Supabase.
# pg_cron, pg_stat_statements, supabase_vault, pg_net sengaja dilewati:
# dikelola platform Supabase dan tidak dipakai objek skema public.
MANUAL_DUMP_EXTENSIONS = ["pg_trgm", "pgcrypto", "uuid-ossp"]

TABLES_SQL = """
SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;
"""


def load_secrets() -> dict:
    secrets = {}
    for line in SECRETS_FILE.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        secrets[k.strip()] = v.strip().strip('"').strip("'")
    return secrets


# ---------------------------------------------------------------------------
# Serialisasi literal SQL (perbaikan K-1)
# ---------------------------------------------------------------------------

def _pg_array_literal(items) -> str:
    """Serialisasi list Python menjadi literal array Postgres '{...}'.

    Elemen teks dikutip ganda; backslash dan kutip ganda di-escape sesuai
    aturan input array Postgres. Terakhir, seluruh literal dibungkus '...'
    dengan kutip tunggal digandakan ('') — wajib karena teks SQL di dalam
    elemen (mis. isi migrasi) mengandung kutip tunggal yang kalau tidak
    digandakan akan memutus literal string SQL.
    """
    parts = []
    for e in items:
        if e is None:
            parts.append("NULL")
        elif isinstance(e, bool):
            parts.append("TRUE" if e else "FALSE")
        elif isinstance(e, (int, float, Decimal)):
            parts.append(str(e))
        elif isinstance(e, list):
            parts.append(_pg_array_literal(e))
        else:
            s = str(e).replace("\\", "\\\\").replace('"', '\\"')
            parts.append('"' + s + '"')
    inner = "{" + ",".join(parts) + "}"
    return "'" + inner.replace("'", "''") + "'"


def quote_literal(v, data_type=None):
    """Serialisasi satu nilai Python menjadi literal SQL yang valid.

    ``data_type`` (dari information_schema, mis. 'jsonb' atau 'ARRAY')
    dipakai untuk membedakan list Python yang berasal dari kolom jsonb
    (→ JSON valid via json.dumps) dan dari kolom ARRAY (→ literal array).
    Tanpa data_type, dict/list diasumsikan jsonb (perilaku lama psycopg2
    untuk kolom jsonb).
    """
    if v is None:
        return "NULL"
    if data_type in ("jsonb", "json"):
        # Kolom jsonb/json: SEMUA nilai harus JSON valid, termasuk skalar
        # (string 'AssetFlow' → '"AssetFlow"', True → 'true', 5 → '5').
        # psycopg2 mengembalikan skalar jsonb sebagai str/int/bool Python,
        # jadi cabang ini harus mendahului cabang bool/int di bawah.
        try:
            text = json.dumps(v, ensure_ascii=False, allow_nan=False)
        except (ValueError, TypeError):
            text = json.dumps(v, ensure_ascii=False)
        return "'" + text.replace("'", "''") + "'"
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float, Decimal)):
        return str(v)
    if isinstance(v, datetime):
        return "'" + v.isoformat() + "'"
    if isinstance(v, date):
        return "'" + v.isoformat() + "'"
    if isinstance(v, time):
        return "'" + v.isoformat() + "'"
    if isinstance(v, UUID):
        return "'" + str(v) + "'"
    if isinstance(v, (bytes, memoryview)):
        return "'\\x" + bytes(v).hex() + "'"
    if isinstance(v, list) and data_type == "ARRAY":
        return _pg_array_literal(v)
    if isinstance(v, (dict, list)):
        # dict/list di luar kolom jsonb (jaga-jaga): tetap JSON valid.
        try:
            text = json.dumps(v, ensure_ascii=False, allow_nan=False)
        except (ValueError, TypeError):
            text = json.dumps(v, ensure_ascii=False)
        return "'" + text.replace("'", "''") + "'"
    s = str(v).replace("'", "''")
    return "'" + s + "'"


def _ensure_semicolon(sql: str) -> str:
    sql = sql.rstrip()
    return sql if sql.endswith(";") else sql + ";"


# ---------------------------------------------------------------------------
# Dump SQL manual (fallback + artefak .sql.gz): DDL lengkap (perbaikan K-2)
# ---------------------------------------------------------------------------

def _dump_columns(cur, schema, table):
    """Definisi kolom memakai format_type (tipe persis, mis. varchar(12),
    numeric(15,3), timestamptz) + NOT NULL + DEFAULT + IDENTITY."""
    cur.execute(
        """
        SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
               a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid),
               a.attidentity, a.attgenerated
        FROM pg_catalog.pg_attribute a
        LEFT JOIN pg_catalog.pg_attrdef d
          ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = (%s || '.' || %s)::regclass
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
        """,
        (schema, table),
    )
    defs = []
    for name, ftype, notnull, default, identity, generated in cur.fetchall():
        d = f'"{name}" {ftype}'
        if identity == "a":
            d += " GENERATED ALWAYS AS IDENTITY"
        elif identity == "d":
            d += " GENERATED BY DEFAULT AS IDENTITY"
        elif generated == "s" and default is not None:
            d += f" GENERATED ALWAYS AS ({default}) STORED"
        if notnull:
            d += " NOT NULL"
        if default is not None and generated != "s":
            d += f" DEFAULT {default}"
        defs.append(d)
    return defs


def _dump_table_constraints(cur, schema, table, contypes):
    """Definisi constraint via pg_get_constraintdef (PK/UNIQUE/CHECK)."""
    cur.execute(
        """
        SELECT conname, pg_catalog.pg_get_constraintdef(oid)
        FROM pg_catalog.pg_constraint
        WHERE conrelid = (%s || '.' || %s)::regclass AND contype = ANY(%s)
        ORDER BY conname
        """,
        (schema, table, list(contypes)),
    )
    return [(name, definition) for name, definition in cur.fetchall()]


def dump_schema_ddl(cur, out, tables):
    """Tulis DDL lengkap skema public (+ supabase_migrations): sequence,
    tabel + PK/UNIQUE/CHECK, lalu (setelah data) FK, indeks, fungsi,
    trigger, dan RLS. Mengembalikan dict jumlah objek untuk laporan."""
    counts = {"sequences": 0, "tables": 0, "fk": 0, "indexes": 0,
              "functions": 0, "triggers": 0, "policies": 0}
    out.write("\n-- ============================================================\n")
    out.write("-- SKEMA LENGKAP (DDL) — dibuat dari pg_catalog\n")
    out.write("-- ============================================================\n")

    # Ekstensi yang dipakai objek skema public.
    cur.execute("SELECT extname FROM pg_extension")
    installed = {r[0] for r in cur.fetchall()}
    for ext in MANUAL_DUMP_EXTENSIONS:
        if ext in installed:
            out.write(f'CREATE EXTENSION IF NOT EXISTS "{ext}";\n')
    out.write("CREATE SCHEMA IF NOT EXISTS supabase_migrations;\n")

    # Sequence skema public (+ nilai saat ini untuk setval pasca-data).
    cur.execute(
        """
        SELECT sequence_name, start_value, minimum_value, maximum_value,
               increment, cycle_option
        FROM information_schema.sequences
        WHERE sequence_schema = 'public' ORDER BY sequence_name
        """
    )
    seqs = cur.fetchall()
    setvals = []
    for name, start, minimum, maximum, inc, cycle in seqs:
        parts = [f'CREATE SEQUENCE "public"."{name}"']
        parts.append(f"START WITH {start}")
        parts.append(f"INCREMENT BY {inc}")
        parts.append(f"MINVALUE {minimum}" if minimum is not None else "NO MINVALUE")
        parts.append(f"MAXVALUE {maximum}" if maximum is not None else "NO MAXVALUE")
        parts.append("CYCLE" if cycle == "YES" else "NO CYCLE")
        out.write(" ".join(parts) + ";\n")
        counts["sequences"] += 1
        cur.execute(f'SELECT last_value, is_called FROM "public"."{name}"')
        last_value, is_called = cur.fetchone()
        setvals.append((name, last_value, is_called))
    # Kepemilikan sequence oleh kolom serial (agar DROP TABLE ikut bersih).
    cur.execute(
        """
        SELECT s.relname, t.relname, a.attname
        FROM pg_catalog.pg_class s
        JOIN pg_catalog.pg_depend d ON d.objid = s.oid
          AND d.classid = 'pg_class'::regclass
          AND d.refclassid = 'pg_class'::regclass
        JOIN pg_catalog.pg_class t ON t.oid = d.refobjid
        JOIN pg_catalog.pg_attribute a
          ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
        JOIN pg_catalog.pg_namespace n ON n.oid = s.relnamespace
        WHERE s.relkind = 'S' AND n.nspname = 'public' AND d.deptype = 'a'
        """
    )
    for seq, tbl, col in cur.fetchall():
        out.write(f'ALTER SEQUENCE "public"."{seq}" OWNED BY "public"."{tbl}"."{col}";\n')

    # DROP + CREATE TABLE (kolom + PK/UNIQUE/CHECK inline; FK menyusul).
    for table in tables:
        col_defs = _dump_columns(cur, "public", table)
        if not col_defs:
            continue
        for conname, condef in _dump_table_constraints(cur, "public", table, ("p", "u", "c")):
            col_defs.append(f'CONSTRAINT "{conname}" {condef}')
        out.write(f'\n-- Table: public.{table}\n')
        out.write(f'DROP TABLE IF EXISTS "public"."{table}" CASCADE;\n')
        out.write(f'CREATE TABLE "public"."{table}" (\n  ' + ",\n  ".join(col_defs) + "\n);\n")
        counts["tables"] += 1
    return counts, setvals


def dump_schema_post_data(cur, out, counts, setvals):
    """Fungsi, FK, indeks, trigger, RLS — ditulis SETELAH data agar urutan
    INSERT tidak peduli dependensi antar tabel. Fungsi DULUAN: indeks
    ekspresi, trigger, dan policy RLS bisa memanggil fungsi (mis. indeks
    atas normalized_item_name) — bila fungsi belakangan, CREATE INDEX
    gagal (temuan saat uji restore 10 Des 2026)."""
    out.write("\n-- ============================================================\n")
    out.write("-- FUNGSI / CONSTRAINT / INDEKS / TRIGGER / RLS (pasca-data)\n")
    out.write("-- ============================================================\n")

    # Fungsi + prosedur skema public BUKAN milik ekstensi (mis. pg_trgm),
    # diurutkan topologis agar fungsi yang memanggil fungsi lain dibuat
    # setelah dependensinya.
    cur.execute(
        """
        SELECT p.oid, p.proname, pg_catalog.pg_get_functiondef(p.oid)
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_depend d
            JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
            WHERE d.objid = p.oid AND d.deptype = 'e')
        ORDER BY p.proname
        """
    )
    funcs = {oid: (name, definition) for oid, name, definition in cur.fetchall()}
    if funcs:
        cur.execute(
            """
            SELECT d.objid, d.refobjid
            FROM pg_catalog.pg_depend d
            WHERE d.objid = ANY(%s) AND d.refobjid = ANY(%s)
              AND d.classid = 'pg_proc'::regclass
              AND d.refclassid = 'pg_proc'::regclass
              AND d.deptype = 'n'
            """,
            (list(funcs), list(funcs)),
        )
        deps = {oid: set() for oid in funcs}
        for objid, refobjid in cur.fetchall():
            if objid in deps and refobjid in deps and objid != refobjid:
                deps[objid].add(refobjid)
        ordered, done = [], set()
        remaining = dict(deps)
        while remaining:
            ready = sorted(o for o, ds in remaining.items() if ds <= done)
            if not ready:  # siklus: keluarkan sisanya alfabetis
                ready = sorted(remaining, key=lambda o: funcs[o][0])
            for oid in ready:
                ordered.append(oid)
                done.add(oid)
                del remaining[oid]
        for oid in ordered:
            out.write(_ensure_semicolon(funcs[oid][1]) + "\n")
            counts["functions"] += 1

    # Foreign key.
    cur.execute(
        """
        SELECT '"public"."' || c.relname || '"' AS tbl, con.conname,
               pg_catalog.pg_get_constraintdef(con.oid)
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        WHERE con.connamespace = 'public'::regnamespace AND con.contype = 'f'
        ORDER BY c.relname, con.conname
        """
    )
    for tbl, conname, condef in cur.fetchall():
        out.write(f'ALTER TABLE {tbl} ADD CONSTRAINT "{conname}" {condef};\n')
        counts["fk"] += 1

    # Indeks (bukan PK/UNIQUE dan bukan penopang constraint).
    cur.execute(
        """
        SELECT pg_catalog.pg_get_indexdef(i.oid)
        FROM pg_catalog.pg_class i
        JOIN pg_catalog.pg_index ix ON ix.indexrelid = i.oid
        JOIN pg_catalog.pg_class c ON c.oid = ix.indrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT ix.indisprimary
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_constraint con
            WHERE con.conindid = i.oid)
        ORDER BY c.relname, i.relname
        """
    )
    for (indexdef,) in cur.fetchall():
        out.write(_ensure_semicolon(indexdef) + "\n")
        counts["indexes"] += 1

    # Trigger non-internal.
    cur.execute(
        """
        SELECT pg_catalog.pg_get_triggerdef(t.oid)
        FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
        ORDER BY c.relname, t.tgname
        """
    )
    for (trigdef,) in cur.fetchall():
        out.write(_ensure_semicolon(trigdef) + "\n")
        counts["triggers"] += 1

    # RLS: ENABLE (+ FORCE) lalu CREATE POLICY per tabel.
    cur.execute(
        """
        SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND (c.relrowsecurity OR EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid))
        ORDER BY c.relname
        """
    )
    for table, enabled, forced in cur.fetchall():
        if enabled:
            out.write(f'ALTER TABLE "public"."{table}" ENABLE ROW LEVEL SECURITY;\n')
        if forced:
            out.write(f'ALTER TABLE "public"."{table}" FORCE ROW LEVEL SECURITY;\n')
    cur.execute(
        """
        SELECT c.relname, p.polname, p.polcmd, p.polpermissive,
               pg_catalog.pg_get_expr(p.polqual, p.polrelid),
               pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid),
               p.polroles::regrole[]::text[]
        FROM pg_catalog.pg_policy p
        JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        WHERE c.relnamespace = 'public'::regnamespace
        ORDER BY c.relname, p.polname
        """
    )
    cmd_map = {"*": "ALL", "r": "SELECT", "a": "INSERT", "w": "UPDATE", "d": "DELETE"}
    for tbl, name, cmd, permissive, qual, with_check, roles in cur.fetchall():
        roles_sql = ", ".join("PUBLIC" if r == "-" else f'"{r}"' for r in (roles or []))
        parts = [f'CREATE POLICY "{name}" ON "public"."{tbl}"']
        parts.append("AS PERMISSIVE" if permissive else "AS RESTRICTIVE")
        parts.append(f"FOR {cmd_map.get(cmd, 'ALL')}")
        if roles_sql:
            parts.append(f"TO {roles_sql}")
        if qual:
            parts.append(f"USING ({qual})")
        if with_check:
            parts.append(f"WITH CHECK ({with_check})")
        out.write(" ".join(parts) + ";\n")
        counts["policies"] += 1

    # Kembalikan nilai sequence ke posisi saat dump.
    for name, last_value, is_called in setvals:
        out.write(
            f"SELECT pg_catalog.setval('\"public\".\"{name}\"', {last_value}, "
            f"{'true' if is_called else 'false'});\n"
        )


def dump_table_data(cur, schema, table, out):
    """INSERT data satu tabel. Trigger dimatikan selama load agar trigger
    audit/guard tidak ikut jalan saat restore (dipulihkan setelahnya).
    Kolom GENERATED (mis. qr_serial_labels.code) dilewati: nilainya
    dihitung ulang otomatis dari kolom sumber saat INSERT."""
    cur.execute(
        """
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_schema = %s AND table_name = %s
          AND is_generated = 'NEVER'
        ORDER BY ordinal_position
        """,
        (schema, table),
    )
    cols = cur.fetchall()
    if not cols:
        return 0
    col_names = [c[0] for c in cols]
    col_types = {c[0]: c[1] for c in cols}
    col_select = ", ".join('"' + c + '"' for c in col_names)
    cur.execute(f'SELECT {col_select} FROM "{schema}"."{table}"')
    rows = cur.fetchall()
    if not rows:
        return 0
    out.write(f'ALTER TABLE "{schema}"."{table}" DISABLE TRIGGER ALL;\n')
    col_list = ", ".join('"' + c + '"' for c in col_names)
    for row in rows:
        vals = ", ".join(
            quote_literal(v, col_types[name]) for v, name in zip(row, col_names)
        )
        out.write(
            f'INSERT INTO "{schema}"."{table}" ({col_list}) VALUES ({vals});\n'
        )
    out.write(f'ALTER TABLE "{schema}"."{table}" ENABLE TRIGGER ALL;\n')
    return len(rows)


def dump_migrations_table(cur, out):
    """Tabel supabase_migrations.schema_migrations (daftar migrasi yang
    sudah diterapkan) + isinya. Kolom statements/rollback bertipe text[]
    sehingga quote_literal dipanggil dengan data_type='ARRAY'."""
    out.write("\n-- Table: supabase_migrations.schema_migrations\n")
    out.write("DROP TABLE IF EXISTS \"supabase_migrations\".\"schema_migrations\" CASCADE;\n")
    col_defs = _dump_columns(cur, "supabase_migrations", "schema_migrations")
    if not col_defs:
        return 0
    out.write('CREATE TABLE "supabase_migrations"."schema_migrations" (\n  '
              + ",\n  ".join(col_defs) + "\n);\n")
    return dump_table_data(cur, "supabase_migrations", "schema_migrations", out)


# ---------------------------------------------------------------------------
# pg_dump asli (artefak utama K-2)
# ---------------------------------------------------------------------------

def _pg_major(version_output: str):
    m = re.search(r"(\d+)(?:\.(\d+))?", version_output or "")
    return int(m.group(1)) if m else None


def _pg_env(lib_dir=None):
    """Env untuk menjalankan binary pg_*; bila binary berasal dari
    instalasi persisten, arahkan LD_LIBRARY_PATH ke libpq paket itu
    (setelah ganti VM, libpq sistem bisa saja belum terpasang)."""
    env = os.environ.copy()
    if lib_dir:
        old = env.get("LD_LIBRARY_PATH", "")
        env["LD_LIBRARY_PATH"] = (str(lib_dir) + (":" + old if old else ""))
    return env


def find_pg_dump(server_major=None):
    """Cari binary pg_dump yang versinya >= versi server (pg_dump menolak
    server yang lebih baru darinya). Urutan: env BACKUP_PG_DUMP,
    instalasi persisten ~/.local/pg17 (selamat dari ganti VM), PATH,
    /usr/lib/postgresql/*/bin/pg_dump (versi tertinggi dulu).
    Mengembalikan (path, major, lib_dir)."""
    candidates = []  # (path, lib_dir)
    env_path = os.environ.get("BACKUP_PG_DUMP", "").strip()
    if env_path:
        candidates.append((env_path, None))
    if PERSISTENT_PG_DUMP.is_file():
        candidates.append((str(PERSISTENT_PG_DUMP), PERSISTENT_PG_LIB))
    which = shutil.which("pg_dump")
    if which:
        candidates.append((which, None))
    for path in sorted(glob.glob("/usr/lib/postgresql/*/bin/pg_dump"), reverse=True):
        if path not in [c[0] for c in candidates]:
            candidates.append((path, None))
    for path, lib_dir in candidates:
        if not (path and os.path.isfile(path) and os.access(path, os.X_OK)):
            continue
        try:
            out = subprocess.run([path, "--version"], capture_output=True,
                                 text=True, timeout=15,
                                 env=_pg_env(lib_dir)).stdout
        except (OSError, subprocess.SubprocessError):
            continue
        major = _pg_major(out)
        if major is None:
            continue
        if server_major is not None and major < server_major:
            print(f"WARNING: pg_dump {path} versi {major} < server {server_major} "
                  f"(pg_dump menolak server lebih baru) — dilewati", file=sys.stderr)
            continue
        return path, major, lib_dir
    return None, None, None


def _find_pg_restore(pg_dump_path, lib_dir=None):
    sibling = str(Path(pg_dump_path).parent / "pg_restore")
    if os.path.isfile(sibling) and os.access(sibling, os.X_OK):
        return sibling, lib_dir
    which = shutil.which("pg_restore")
    return (which, None) if which else (None, None)


def run_pg_dump(pg_dump_path, secrets, dump_path, lib_dir=None):
    """Jalankan pg_dump format custom. Coba dulu semua skema; bila gagal
    (mis. hak akses auth/storage), ulangi hanya public + supabase_migrations.
    Mengembalikan (ok, stderr_terakhir)."""
    env = os.environ.copy()
    env["PGPASSWORD"] = secrets["DB_PASSWORD"]
    if lib_dir:
        old = env.get("LD_LIBRARY_PATH", "")
        env["LD_LIBRARY_PATH"] = (str(lib_dir) + (":" + old if old else ""))
    base = [pg_dump_path, "-h", secrets["DB_HOST"], "-p", secrets.get("DB_PORT", "5432"),
            "-U", secrets["DB_USER"], "-d", secrets.get("DB_NAME", "postgres"),
            "--format=custom", "--no-owner", "--no-privileges", "--no-comments"]
    attempts = [PG_DUMP_SCHEMAS, ["public", "supabase_migrations"]]
    last_err = ""
    for schemas in attempts:
        cmd = base + [a for s in schemas for a in ("--schema", s)] + ["-f", str(dump_path)]
        try:
            proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=900)
        except subprocess.SubprocessError as e:
            last_err = str(e)
            continue
        last_err = proc.stderr.strip()
        if proc.returncode == 0 and dump_path.exists() and dump_path.stat().st_size > 0:
            return True, ""
        if dump_path.exists():
            dump_path.unlink(missing_ok=True)
    return False, last_err


def verify_custom_dump(pg_dump_path, dump_path, lib_dir=None):
    """Validasi artefak pg_dump dengan pg_restore --list (tanpa restore)."""
    pg_restore, _ = _find_pg_restore(pg_dump_path, lib_dir)
    if not pg_restore:
        return False, "pg_restore tidak ditemukan"
    try:
        proc = subprocess.run([pg_restore, "--list", str(dump_path)],
                              capture_output=True, text=True, timeout=120,
                              env=_pg_env(lib_dir))
    except subprocess.SubprocessError as e:
        return False, str(e)
    if proc.returncode != 0:
        return False, proc.stderr.strip()[-500:]
    entries = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    return True, f"{len(entries)} entri"


# ---------------------------------------------------------------------------
# Cek integritas pasca-backup + salinan kedua + retensi bulanan (T-8/T-9)
# ---------------------------------------------------------------------------

def _send_alarm(subject, body):
    """Kirim alarm email ke Anggi; kegagalan alarm sendiri hanya dicatat
    (jangan menutupi error aslinya)."""
    try:
        sys.path.insert(0, str(HERE / "scripts"))
        from backup_alert import send_alarm  # noqa: E402
        send_alarm(subject, body)
        print(f"   alarm terkirim ke Anggi: {subject}", file=sys.stderr)
    except Exception as e:  # noqa: BLE001 — alarm gagal, jangan crash
        print(f"WARNING: alarm email gagal dikirim: {e}", file=sys.stderr)


def check_sql_gz_integrity(gz_path):
    """Buka .sql.gz, hitung INSERT per tabel public + CREATE TABLE.

    Mengembalikan (ok, info, problems): ok=False hanya bila file tidak
    bisa dibuka, 0 tabel, atau 0 baris (keras). Perbandingan dengan
    laporan backup sebelumnya hanya menghasilkan peringatan (penurunan
    baris bisa sah, mis. purge) — dicatat di laporan, bukan gagal.
    """
    rows_by_table = {}
    tables_created = set()
    try:
        with gzip.open(gz_path, "rt", encoding="utf-8",
                       errors="replace") as f:
            for line in f:
                if line.startswith('INSERT INTO "public"."'):
                    name = line.split('"')[3]
                    rows_by_table[name] = rows_by_table.get(name, 0) + 1
                elif line.startswith('CREATE TABLE "public"."'):
                    tables_created.add(line.split('"')[3])
    except (OSError, EOFError, gzip.BadGzipFile) as e:
        return False, {}, [f"tidak bisa membuka {gz_path.name}: {e}"]
    total_rows = sum(rows_by_table.values())
    info = {"tables": len(tables_created),
            "rows": total_rows,
            "rows_by_table": rows_by_table}
    problems = []
    if not tables_created:
        problems.append("0 tabel di .sql.gz (file kosong/rusak?)")
    if total_rows == 0:
        problems.append("0 baris di .sql.gz (file kosong/rusak?)")
    prev = {}
    try:
        prev = json.loads(REPORT_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        prev = {}
    warnings = []
    if prev and isinstance(prev.get("rows"), int) and prev["rows"] > 0:
        drop = (prev["rows"] - total_rows) / prev["rows"]
        if drop > 0.05:
            warnings.append(
                f"total baris turun {drop:.1%} vs backup sebelumnya "
                f"({prev['rows']} -> {total_rows}, stamp "
                f"{prev.get('stamp', '?')}) — periksa apakah purge sah")
        for table, prev_rows in (prev.get("rows_by_table") or {}).items():
            if prev_rows > 0 and rows_by_table.get(table, 0) == 0:
                warnings.append(
                    f"tabel {table} kini 0 baris (sebelumnya {prev_rows})")
        if prev.get("tables") and prev["tables"] != len(tables_created):
            warnings.append(
                f"jumlah tabel berubah: {prev['tables']} -> "
                f"{len(tables_created)}")
    info["warnings"] = warnings
    info["previous_stamp"] = prev.get("stamp")
    info["previous_rows"] = prev.get("rows")
    return (len(problems) == 0), info, problems


def _copy_pair(gz_path, dump_path, dest_dir):
    """Salin satu pasangan backup ke direktori tujuan."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(gz_path, dest_dir / gz_path.name)
    if dump_path is not None and dump_path.exists():
        shutil.copy2(dump_path, dest_dir / dump_path.name)


def _prune_pairs(directory, keep):
    """Hapus pasangan lama di direktori, sisakan `keep` terbaru."""
    pairs = sorted(directory.glob("assetflow-*.sql.gz"))
    for old in pairs[:-keep]:
        old.unlink()
        old.with_suffix("").with_suffix(".dump").unlink(missing_ok=True)


def _monthly_snapshot(base_dir, gz_path, dump_path):
    """Simpan 1 pasangan per bulan (YYYYMM dari stamp) selama 12 bulan."""
    monthly_dir = base_dir / "monthly"
    month = gz_path.name.split("-")[1][:6]  # assetflow-YYYYMMDD-HHMM...
    monthly_dir.mkdir(parents=True, exist_ok=True)
    if not list(monthly_dir.glob(f"assetflow-{month}*.sql.gz")):
        _copy_pair(gz_path, dump_path, monthly_dir)
    _prune_pairs(monthly_dir, MONTHLY_KEEP)


def _mirror_storage(src_dir, dest_dir):
    """Cerminkan folder backup storage ke salinan kedua: salin file
    baru/berubah saja (banding ukuran+mtime); TIDAK PERNAH menghapus
    file lokal bila file sumber hilang (lebih aman)."""
    if not src_dir.exists():
        return 0
    copied = 0
    for src in sorted(src_dir.rglob("*")):
        if not src.is_file():
            continue
        dst = dest_dir / src.relative_to(src_dir)
        if dst.exists():
            sst, dst_st = src.stat(), dst.stat()
            if (dst_st.st_size == sst.st_size
                    and int(dst_st.st_mtime) == int(sst.st_mtime)):
                continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied += 1
    return copied


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def _run_backup():
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    try:
        secrets = load_secrets()
    except OSError as e:
        print(f"ERROR: tidak bisa membaca .secrets/db-backup.env: {e}",
              file=sys.stderr)
        _send_alarm("[AssetFlow] Backup GAGAL — kredensial tidak terbaca",
                    f"backup-db.py tidak bisa membaca .secrets/db-backup.env: {e}\n"
                    "Backup mingguan TIDAK JALAN. Periksa file kredensial di VM.")
        return 1
    host = secrets.get("DB_HOST", "")
    port = secrets.get("DB_PORT", "6543")
    user = secrets.get("DB_USER", "")
    password = secrets.get("DB_PASSWORD", "")
    dbname = secrets.get("DB_NAME", "postgres")
    if not all([host, user, password]):
        print("ERROR: kredensial backup tidak lengkap di .secrets/db-backup.env", file=sys.stderr)
        _send_alarm("[AssetFlow] Backup GAGAL — kredensial tidak lengkap",
                    "backup-db.py: DB_HOST/DB_USER/DB_PASSWORD tidak lengkap di "
                    ".secrets/db-backup.env.\nBackup mingguan TIDAK JALAN.")
        return 1

    now = datetime.now(timezone(timedelta(hours=7)))
    stamp = now.strftime("%Y%m%d-%H%M")
    out_path = BACKUP_DIR / f"assetflow-{stamp}.sql"
    gz_path = BACKUP_DIR / f"assetflow-{stamp}.sql.gz"
    dump_path = BACKUP_DIR / f"assetflow-{stamp}.dump"

    try:
        conn = psycopg2.connect(host=host, port=port, user=user, password=password, dbname=dbname)
    except psycopg2.Error as e:
        print(f"ERROR: tidak bisa terhubung ke database: {e}", file=sys.stderr)
        _send_alarm("[AssetFlow] Backup GAGAL — database tidak terjangkau",
                    f"backup-db.py tidak bisa terhubung ke database "
                    f"(host {host}, port {port}):\n{e}\nBackup mingguan TIDAK JALAN.")
        return 1
    conn.autocommit = True
    total_rows = 0
    total_tables = 0
    schema_counts = {}
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT current_setting('server_version_num')")
            server_major = int(cur.fetchone()[0]) // 10000
            cur.execute(TABLES_SQL)
            tables = [r[0] for r in cur.fetchall()]
            with open(out_path, "w", encoding="utf-8") as out:
                out.write(f"-- AssetFlow backup {now.isoformat()}\n")
                out.write("-- Dibuat otomatis oleh backup-db.py (mingguan)\n")
                out.write("-- Artefak pendamping (skema lengkap): "
                          "assetflow-<stamp>.dump (pg_dump custom format)\n")
                out.write("SET client_encoding = 'UTF8';\n")
                out.write("SET standard_conforming_strings = on;\n")
                out.write("SET search_path = public;\n")
                schema_counts, setvals = dump_schema_ddl(cur, out, tables)
                total_tables = schema_counts["tables"]
                # Data public + daftar migrasi yang diterapkan.
                for table in tables:
                    total_rows += dump_table_data(cur, "public", table, out)
                try:
                    total_rows += dump_migrations_table(cur, out)
                except psycopg2.Error as e:
                    print(f"WARNING: supabase_migrations tidak bisa di-dump: {e}",
                          file=sys.stderr)
                    conn.rollback()
                dump_schema_post_data(cur, out, schema_counts, setvals)
    except psycopg2.Error as e:
        print(f"ERROR: dump database gagal: {e}", file=sys.stderr)
        _send_alarm("[AssetFlow] Backup GAGAL — dump database error",
                    f"backup-db.py gagal saat dump database:\n{e}\n"
                    f"Backup {stamp} TIDAK SELESAI.")
        return 1
    finally:
        conn.close()

    # Gzip + hapus file SQL mentah.
    with open(out_path, "rb") as f_in, gzip.open(gz_path, "wb") as f_out:
        f_out.writelines(f_in)
    out_path.unlink()

    # Artefak utama: pg_dump custom format (skema lengkap + data).
    # Diutamakan instalasi persisten ~/.local/pg17 (tahan ganti VM).
    pg_dump_path, pg_major, pg_lib_dir = find_pg_dump(server_major)
    pg_status = "tidak dibuat"
    if pg_dump_path is None:
        print("WARNING: pg_dump >= versi server tidak ditemukan — hanya dump "
              "SQL manual yang dihasilkan (tetap berisi DDL lengkap). "
              "Pasang ulang client persisten (lihat docs/BACKUP_AND_RESTORE.md "
              f"§4.4) agar artefak .dump ikut dibuat.", file=sys.stderr)
    else:
        ok, err = run_pg_dump(pg_dump_path, secrets, dump_path, pg_lib_dir)
        if ok:
            valid, info = verify_custom_dump(pg_dump_path, dump_path, pg_lib_dir)
            pg_status = (f"OK (pg_dump {pg_major} dari {pg_dump_path}, "
                         f"pg_restore --list: {info})"
                         if valid else f"dibuat tapi VERIFIKASI GAGAL: {info}")
            if not valid:
                print(f"WARNING: {pg_status}", file=sys.stderr)
        else:
            pg_status = f"GAGAL: {err[-500:]}"
            print(f"WARNING: pg_dump gagal — {pg_status}. Dump SQL manual "
                  f"tetap dihasilkan sebagai fallback.", file=sys.stderr)

    # Cek integritas pasca-backup (T-8): buka .gz, hitung tabel/baris,
    # bandingkan dengan backup sebelumnya. Gagal keras -> alarm + exit 1
    # (artefak tetap disimpan, tapi TIDAK disalin ke lokasi kedua dan
    # retensi TIDAK diprune — backup lama dipertahankan).
    integ_ok, integ_info, integ_problems = check_sql_gz_integrity(gz_path)
    if not integ_ok:
        detail = "\n".join(f"- {p}" for p in integ_problems)
        print(f"ERROR: integritas backup gagal:\n{detail}", file=sys.stderr)
        _send_alarm("[AssetFlow] Backup GAGAL — integritas artefak",
                    f"Cek integritas pasca-backup {gz_path.name} GAGAL:\n"
                    f"{detail}\nArtefak disimpan di backups/ tapi belum "
                    f"dianggap sehat — jangan andalkan untuk restore "
                    f"sampai diperiksa.")
        return 1
    for w in integ_info.get("warnings", []):
        print(f"WARNING integritas: {w}", file=sys.stderr)

    # Retensi: simpan KEEP pasangan terakhir (stamp yang sama = 1 pasangan).
    _prune_pairs(BACKUP_DIR, KEEP)

    # Salinan kedua + retensi bulanan (T-9). Salinan kedua masih di VM
    # yang sama — bukan perlindungan dari kehilangan home dir.
    second_info = ""
    try:
        _copy_pair(gz_path, dump_path if dump_path.exists() else None,
                   SECOND_BACKUP_DIR)
        _prune_pairs(SECOND_BACKUP_DIR, KEEP)
        _monthly_snapshot(BACKUP_DIR, gz_path,
                          dump_path if dump_path.exists() else None)
        _monthly_snapshot(SECOND_BACKUP_DIR, gz_path,
                          dump_path if dump_path.exists() else None)
        storage_copied = _mirror_storage(BACKUP_DIR / "storage",
                                         SECOND_BACKUP_DIR / "storage")
        second_info = (f"salinan ke-2: {SECOND_BACKUP_DIR} "
                       f"(storage +{storage_copied} file)")
    except OSError as e:
        print(f"WARNING: salinan kedua gagal: {e}", file=sys.stderr)

    # Laporan backup terakhir (dipakai cek integritas minggu depan).
    report = {
        "stamp": stamp,
        "generated_at": now.isoformat(),
        "sql_gz": gz_path.name,
        "dump": dump_path.name if dump_path.exists() else None,
        "tables": integ_info["tables"],
        "rows": integ_info["rows"],
        "rows_by_table": integ_info["rows_by_table"],
        "pg_dump": pg_status,
        "warnings": integ_info.get("warnings", []),
        "integrity_ok": True,
    }
    try:
        REPORT_FILE.write_text(json.dumps(report, indent=2) + "\n",
                               encoding="utf-8")
        shutil.copy2(REPORT_FILE, SECOND_BACKUP_DIR / REPORT_FILE.name)
    except OSError as e:
        print(f"WARNING: laporan backup tidak bisa ditulis: {e}",
              file=sys.stderr)

    size_mb = gz_path.stat().st_size / (1024 * 1024)
    dump_info = ""
    if dump_path.exists():
        dump_info = f", dump {(dump_path.stat().st_size / (1024 * 1024)):.1f} MB"
    print(f"OK backup {gz_path.name}: {total_tables} tabel, {total_rows} baris, "
          f"{size_mb:.1f} MB{dump_info}")
    print(f"   skema: {schema_counts.get('sequences', 0)} sequence, "
          f"{schema_counts.get('fk', 0)} FK, {schema_counts.get('indexes', 0)} indeks, "
          f"{schema_counts.get('functions', 0)} fungsi, "
          f"{schema_counts.get('triggers', 0)} trigger, "
          f"{schema_counts.get('policies', 0)} policy RLS")
    print(f"   pg_dump: {pg_status}")
    print(f"   integritas: {integ_info['tables']} tabel, "
          f"{integ_info['rows']} baris di .sql.gz"
          + (f"; peringatan: {'; '.join(integ_info['warnings'])}"
             if integ_info.get("warnings") else ""))
    if second_info:
        print(f"   {second_info.strip()}")
    return 0


def main():
    """Pembungkus: kegagalan tak terduga tetap mengirim alarm (T-8)."""
    try:
        return _run_backup()
    except Exception:
        import traceback
        tb = traceback.format_exc()[-2000:]
        print(f"ERROR tak terduga di backup-db.py:\n{tb}", file=sys.stderr)
        _send_alarm("[AssetFlow] Backup GAGAL — error tak terduga",
                    f"backup-db.py berhenti karena error tak terduga:\n{tb}\n"
                    "Backup mingguan TIDAK SELESAI.")
        return 1


if __name__ == "__main__":
    sys.exit(main())
