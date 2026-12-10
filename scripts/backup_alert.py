#!/usr/bin/env python3
"""Alarm email kegagalan backup AssetFlow (T-8).

Mengirim email ke Anggi lewat SMTP Gmail yang SUDAH ADA untuk email stok
harian (kredensial yang sama: ``~/workspace/assetflow/.secrets/gmail-smtp.env``,
pola yang sama dengan ``kirim_email_stok_harian.py``). Dipakai oleh
``backup-db.py`` (gagal backup / integritas gagal), ``verify-backup.py``
(uji restore FAIL), dan ``backup-storage-local.py`` (unduhan storage gagal).

Kredensial TIDAK PERNAH dicetak ke log/output. Penerima default Anggi
(alamat yang sama dengan penerima [TEST] email stok harian); bisa diubah
lewat env ``BACKUP_ALARM_TO``.

Pemakaian:
    python3 scripts/backup_alert.py --subject "..." --body "..."
    python3 scripts/backup_alert.py --subject "..." --body-file /tmp/pesan.txt
    python3 scripts/backup_alert.py --check-smtp   # login SMTP saja, tanpa kirim
    python3 scripts/backup_alert.py --dry-run --subject ... --body ...
"""
import argparse
import os
import sys

# Penerima alarm: Anggi (sama dengan penerima [TEST] email stok harian).
ALARM_RECIPIENT = os.environ.get("BACKUP_ALARM_TO", "anggi.wibowo@sicepat.com")
SMTP_CREDS_FILE = os.path.expanduser(
    "~/workspace/assetflow/.secrets/gmail-smtp.env")


def _load_smtp_creds():
    if not os.path.exists(SMTP_CREDS_FILE):
        raise RuntimeError(
            "SMTP belum disiapkan: file gmail-smtp.env tidak ada")
    creds = {}
    with open(SMTP_CREDS_FILE, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                creds[k.strip()] = v.strip()
    user = creds.get("GMAIL_USER", "")
    pw = creds.get("GMAIL_APP_PASSWORD", "").replace(" ", "")
    if not user or not pw:
        raise RuntimeError(
            "SMTP belum disiapkan: GMAIL_USER/GMAIL_APP_PASSWORD kosong "
            "di gmail-smtp.env")
    return user, pw


def send_alarm(subject, body, recipient=ALARM_RECIPIENT):
    """Kirim satu email alarm via SMTP Gmail (smtp.gmail.com:587, STARTTLS).

    Mengembalikan True bila terkirim. Melempar RuntimeError bila kredensial
    tidak ada / login gagal / kirim gagal — pemanggil yang memutuskan apakah
    kegagalan alarm itu sendiri perlu dicatat (jangan menelan diam-diam).
    """
    import smtplib
    from email.message import EmailMessage

    user, pw = _load_smtp_creds()
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = user
    msg["To"] = recipient
    msg.set_content(body)
    with smtplib.SMTP("smtp.gmail.com", 587, timeout=60) as s:
        s.ehlo()
        s.starttls()
        s.ehlo()
        s.login(user, pw)
        s.send_message(msg)
    return True


def check_smtp():
    """Login SMTP saja (tanpa mengirim) — untuk uji kredensial."""
    import smtplib

    user, pw = _load_smtp_creds()
    with smtplib.SMTP("smtp.gmail.com", 587, timeout=60) as s:
        s.ehlo()
        s.starttls()
        s.ehlo()
        s.login(user, pw)
    return user


def main():
    ap = argparse.ArgumentParser(
        description="Kirim email alarm kegagalan backup AssetFlow ke Anggi.")
    ap.add_argument("--subject", default="[AssetFlow] Alarm backup",
                    help="subjek email alarm")
    ap.add_argument("--body", default="",
                    help="isi email alarm (teks polos)")
    ap.add_argument("--body-file", default=None,
                    help="baca isi email dari file")
    ap.add_argument("--to", default=ALARM_RECIPIENT,
                    help="penerima (default: Anggi)")
    ap.add_argument("--dry-run", action="store_true",
                    help="tampilkan yang akan dikirim, tanpa mengirim")
    ap.add_argument("--check-smtp", action="store_true",
                    help="login SMTP saja untuk uji kredensial, tanpa kirim")
    args = ap.parse_args()

    if args.check_smtp:
        try:
            user = check_smtp()
        except Exception as e:
            print(f"SMTP CHECK GAGAL: {e}", file=sys.stderr)
            return 1
        print(f"SMTP CHECK OK: login sebagai {user} berhasil "
              f"(tidak ada email dikirim)")
        return 0

    body = args.body
    if args.body_file:
        with open(args.body_file, encoding="utf-8") as f:
            body = f.read()
    if args.dry_run:
        print(f"[dry-run] To: {args.to}")
        print(f"[dry-run] Subject: {args.subject}")
        print("[dry-run] Body:")
        print(body)
        return 0
    try:
        send_alarm(args.subject, body, recipient=args.to)
    except Exception as e:
        print(f"ALARM GAGAL DIKIRIM: {e}", file=sys.stderr)
        return 1
    print(f"ALARM TERKIRIM: {args.subject} -> {args.to}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
