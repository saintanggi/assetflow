#!/usr/bin/env python3
"""Backup lokal file Supabase Storage AssetFlow (T-7).

Mengunduh isi bucket ``surat-jalan``, ``asset-photos``, dan ``item-photos``
ke folder backup di VM — TANPA menyentuh GitHub Actions (lapisan itu
ditahan atas keputusan Anggi 7 Des 2026) dan TANPA mengubah
``scripts/backup-storage.mjs`` (jalur GitHub Actions).

Cara kerja:
- Daftar file dibaca dari ``storage.objects`` lewat koneksi database yang
  sama dengan ``backup-db.py`` (kredensial ``.secrets/db-backup.env``) —
  tidak butuh kunci baru untuk daftar isi bucket.
- Bucket PUBLIK (``asset-photos``, ``item-photos``) diunduh lewat URL
  publik Storage, tanpa autentikasi.
- Bucket PRIVAT (``surat-jalan`` — flag ``public`` di live ternyata
  ``false`` walau migrasinya menulis ``true``) HANYA bisa diunduh dengan
  ``SUPABASE_SERVICE_ROLE_KEY``. Kunci itu TIDAK ADA di VM ini; isi file
  ``.secrets/storage-backup.env`` (mode 600) dengan::

      SUPABASE_URL=https://<ref>.supabase.co
      SUPABASE_SERVICE_ROLE_KEY=<service_role key dari Dashboard -> API Keys>

  Selama kunci belum ada, bucket privat DILEWATI dengan peringatan keras
  dan skrip keluar 2 (sebagian) — jangan menganggap foto Surat Jalan
  sudah ter-backup sebelum kunci ini diisi dan unduhan penuh tercatat.

Idempotent: manifest ``storage-manifest.json`` di folder tujuan mencatat
nama + ukuran + ``updated_at`` tiap file; file yang tidak berubah
DILEWATI (tidak diunduh ulang). File lokal TIDAK PERNAH dihapus bila
file di Storage hilang — penghapusan hanya manual.

Pemakaian:
    python3 scripts/backup-storage-local.py [--out DIR] [--bucket N ...]
    python3 scripts/backup-storage-local.py --list-only
    python3 scripts/backup-storage-local.py --dry-run
    python3 scripts/backup-storage-local.py --out /tmp/storage-test

Keluar 0 bila semua bucket terunduh penuh, 2 bila ada bucket privat yang
dilewati karena kunci belum ada, 1 bila error keras.
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, "/home/hatch/.local/lib/python3.12/site-packages")

HERE = Path(__file__).resolve().parent.parent
SECRETS_FILE = HERE / ".secrets" / "db-backup.env"
STORAGE_SECRETS_FILE = HERE / ".secrets" / "storage-backup.env"
DEFAULT_OUT = HERE / "backups" / "storage"

# Bucket yang di-backup (sesuai audit T-7). Bucket lain di project yang
# sama sengaja tidak ikut — tambah ke daftar ini bila ada bucket baru.
TARGET_BUCKETS = ["surat-jalan", "asset-photos", "item-photos"]

MAX_RETRIES = 3


def load_kv_file(path):
    kv = {}
    if not path.exists():
        return kv
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        kv[k.strip()] = v.strip().strip('"').strip("'")
    return kv


def derive_project_ref(secrets):
    """Turunkan <ref> Supabase dari kredensial DB (tanpa menebak URL).

    DB_USER pooler berbentuk ``postgres.<ref>``; direct host berbentuk
    ``db.<ref>.supabase.co``. Env SUPABASE_URL mengalahkan keduanya.
    """
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    if url:
        return url
    host = secrets.get("DB_HOST", "")
    if host.startswith("db.") and ".supabase.co" in host:
        return "https://" + host.split(".", 1)[1]
    user = secrets.get("DB_USER", "")
    if user.startswith("postgres."):
        return "https://" + user.split(".", 1)[1] + ".supabase.co"
    return None


def safe_local_path(root, relative):
    """Samakan pengaman path dengan scripts/backup-storage.mjs: tolak
    ``..`` dan path yang keluar dari root."""
    root = Path(root).resolve()
    parts = [p for p in str(relative).replace("\\", "/").split("/")
             if p not in ("", ".")]
    if not parts or any(p == ".." or "\0" in p for p in parts):
        raise ValueError(f"Path objek Storage tidak aman: {relative}")
    target = (root.joinpath(*parts)).resolve()
    if target != root and root not in target.parents:
        raise ValueError(f"Path objek keluar dari direktori tujuan: {relative}")
    return target


def encode_storage_path(object_path):
    return "/".join(quote(seg) for seg in str(object_path).split("/")
                    if seg != "")


def list_storage_objects(secrets):
    """Daftar bucket + file dari storage.objects (read-only).

    Mengembalikan (buckets, files): buckets = {id: public_bool},
    files = [{bucket, path, size, updated_at}] untuk bucket target saja.
    """
    import psycopg2

    conn = psycopg2.connect(
        host=secrets["DB_HOST"], port=secrets.get("DB_PORT", "5432"),
        user=secrets["DB_USER"], password=secrets["DB_PASSWORD"],
        dbname=secrets.get("DB_NAME", "postgres"))
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id, public FROM storage.buckets ORDER BY id")
            buckets = {r[0]: bool(r[1]) for r in cur.fetchall()}
            cur.execute(
                """
                SELECT bucket_id, name,
                       (metadata->>'size')::bigint, updated_at
                FROM storage.objects
                WHERE bucket_id = ANY(%s)
                ORDER BY bucket_id, name
                """,
                (TARGET_BUCKETS,))
            files = [{"bucket": b, "path": n, "size": int(s or 0),
                      "updated_at": u.isoformat() if u else None}
                     for b, n, s, u in cur.fetchall()]
    finally:
        conn.close()
    return buckets, files


def download_with_retry(url, headers, expected_size, timeout=120):
    """Unduh satu URL dengan retry + resume (HTTP Range).

    Koneksi ke Storage kadang terputus di tengah file (IncompleteRead /
    ukuran terpotong acak); tiap percobaan lanjutan memakai header
    ``Range: bytes=<sudah-dapat>-`` sehingga unduhan dilanjutkan, bukan
    diulang dari nol. Gagal bila ukuran akhir tidak cocok.
    """
    buf = bytearray()
    last_err = None
    attempts = MAX_RETRIES * 3
    for attempt in range(1, attempts + 1):
        try:
            req_headers = dict(headers)
            if buf:
                req_headers["Range"] = f"bytes={len(buf)}-"
            req = urllib.request.Request(url, headers=req_headers,
                                         method="GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status not in (200, 206):
                    raise urllib.error.HTTPError(
                        url, resp.status, f"HTTP {resp.status}", None, None)
                if resp.status == 200 and buf:
                    # Server mengabaikan Range: mulai lagi dari nol.
                    buf = bytearray()
                while True:
                    chunk = resp.read(1024 * 256)
                    if not chunk:
                        break
                    buf.extend(chunk)
            if expected_size and len(buf) != expected_size:
                raise IOError(
                    f"ukuran tidak cocok: dapat {len(buf)}, "
                    f"harusnya {expected_size}")
            return bytes(buf)
        except Exception as e:  # noqa: BLE001 — resume lalu lempar terakhir
            last_err = e
            if attempt < attempts:
                time.sleep(2)
    raise last_err


def backup_storage(out_dir, buckets_filter=None, dry_run=False,
                   list_only=False):
    secrets = load_kv_file(SECRETS_FILE)
    if not all([secrets.get("DB_HOST"), secrets.get("DB_USER"),
                secrets.get("DB_PASSWORD")]):
        print("ERROR: kredensial backup tidak lengkap di "
              ".secrets/db-backup.env", file=sys.stderr)
        return 1, None

    storage_secrets = load_kv_file(STORAGE_SECRETS_FILE)
    service_key = (os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "") or
                   storage_secrets.get("SUPABASE_SERVICE_ROLE_KEY", ""))
    project_url = (os.environ.get("SUPABASE_URL", "") or
                   storage_secrets.get("SUPABASE_URL", "") or
                   derive_project_ref(secrets))
    if not project_url:
        print("ERROR: tidak bisa menurunkan URL Supabase dari kredensial DB; "
              "isi SUPABASE_URL di .secrets/storage-backup.env",
              file=sys.stderr)
        return 1, None
    project_url = project_url.rstrip("/")

    buckets, files = list_storage_objects(secrets)
    if buckets_filter:
        wanted = set(buckets_filter)
        files = [f for f in files if f["bucket"] in wanted]
        buckets = {b: p for b, p in buckets.items() if b in wanted}
    for b in TARGET_BUCKETS:
        if b not in buckets and (not buckets_filter or b in buckets_filter):
            print(f"PERINGATAN: bucket {b} tidak ada di storage.buckets",
                  file=sys.stderr)

    out_dir = Path(out_dir)
    manifest_path = out_dir / "storage-manifest.json"
    old_manifest = {}
    if manifest_path.exists():
        try:
            old_manifest = json.loads(manifest_path.read_text(
                encoding="utf-8"))
        except (ValueError, OSError):
            old_manifest = {}
    old_files = {(f.get("bucket"), f.get("path")): f
                 for f in old_manifest.get("files", [])}

    if list_only:
        for b in sorted(buckets):
            n = sum(1 for f in files if f["bucket"] == b)
            total = sum(f["size"] for f in files if f["bucket"] == b)
            print(f"  {b}: {n} file, {total / (1024 * 1024):.1f} MB, "
                  f"public={buckets[b]}")
        print(f"TOTAL: {len(files)} file, "
              f"{sum(f['size'] for f in files) / (1024 * 1024):.1f} MB")
        return 0, None

    skipped_private = []
    downloaded = 0
    skipped_unchanged = 0
    failed = []
    total_bytes = 0
    manifest_files = []
    for f in files:
        bucket, path = f["bucket"], f["path"]
        is_public = buckets.get(bucket, False)
        old = old_files.get((bucket, path))
        dest = safe_local_path(out_dir / bucket, path)
        manifest_files.append(
            {"bucket": bucket, "path": path, "size": f["size"],
             "updated_at": f["updated_at"]})
        if not is_public and not service_key:
            skipped_private.append(f"{bucket}/{path}")
            continue
        if (old and old.get("size") == f["size"]
                and old.get("updated_at") == f["updated_at"]
                and dest.exists()
                and dest.stat().st_size == f["size"]):
            skipped_unchanged += 1
            total_bytes += f["size"]
            continue
        if dry_run:
            downloaded += 1
            total_bytes += f["size"]
            continue
        if is_public:
            url = (f"{project_url}/storage/v1/object/public/{bucket}/"
                   + encode_storage_path(path))
            headers = {}
        else:
            url = (f"{project_url}/storage/v1/object/{bucket}/"
                   + encode_storage_path(path))
            headers = {"apikey": service_key,
                       "Authorization": f"Bearer {service_key}"}
        try:
            data = download_with_retry(url, headers, f["size"])
        except Exception as e:  # noqa: BLE001 — catat, lanjut file berikut
            failed.append(f"{bucket}/{path}: {e}")
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        downloaded += 1
        total_bytes += len(data)

    if not dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)
        manifest = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "project_url": project_url,
            "total_files": len(files),
            "total_bytes": total_bytes,
            "downloaded": downloaded,
            "skipped_unchanged": skipped_unchanged,
            "skipped_private_no_key": sorted({s.split("/", 1)[0]
                                              for s in skipped_private}),
            "failed": failed,
            "buckets": {b: {"public": buckets.get(b),
                            "files": sum(1 for f in files
                                         if f["bucket"] == b),
                            "bytes": sum(f["size"] for f in files
                                         if f["bucket"] == b)}
                        for b in sorted(buckets)},
            "files": manifest_files,
        }
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n",
                                 encoding="utf-8")

    if failed:
        print(f"ERROR: {len(failed)} file gagal diunduh:", file=sys.stderr)
        for line in failed[:10]:
            print(f"  - {line}", file=sys.stderr)
        return 1, None
    if skipped_private:
        n_buckets = sorted({s.split("/", 1)[0] for s in skipped_private})
        print(f"PERINGATAN: {len(skipped_private)} file di bucket privat "
              f"{', '.join(n_buckets)} DILEWATI — butuh "
              f"SUPABASE_SERVICE_ROLE_KEY di .secrets/storage-backup.env "
              f"(lihat header skrip). Foto Surat Jalan BELUM ter-backup.",
              file=sys.stderr)
        print(f"OK (SEBAGIAN) storage backup: {downloaded} baru, "
              f"{skipped_unchanged} tidak berubah, "
              f"{total_bytes / (1024 * 1024):.1f} MB")
        return 2, None
    print(f"OK storage backup: {downloaded} baru, {skipped_unchanged} "
          f"tidak berubah, {len(files)} file, "
          f"{total_bytes / (1024 * 1024):.1f} MB -> {out_dir}")
    return 0, None


def main():
    ap = argparse.ArgumentParser(
        description="Backup lokal file Supabase Storage AssetFlow (T-7).")
    ap.add_argument("--out", default=str(DEFAULT_OUT),
                    help="folder tujuan (default: backups/storage)")
    ap.add_argument("--bucket", action="append", default=None,
                    help="hanya bucket ini (bisa diulang)")
    ap.add_argument("--list-only", action="store_true",
                    help="tampilkan daftar file + ukuran, tanpa mengunduh")
    ap.add_argument("--dry-run", action="store_true",
                    help="hitung yang akan diunduh, tanpa menulis file")
    args = ap.parse_args()
    code, _ = backup_storage(args.out, buckets_filter=args.bucket,
                             dry_run=args.dry_run,
                             list_only=args.list_only)
    return code


if __name__ == "__main__":
    sys.exit(main())
