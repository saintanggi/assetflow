-- Tambah kolom referensi (nomor PO) untuk registrasi barcode belakangan.
ALTER TABLE public.inventory_unit_barcodes ADD COLUMN IF NOT EXISTS referensi text;
