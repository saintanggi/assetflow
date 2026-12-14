/**
 * Keputusan target paste: apakah event paste ditujukan ke kolom teks
 * (input, textarea, select, atau elemen contentEditable)?
 *
 * Dipakai handler paste foto Surat Jalan level document di TransactionForm.
 * Copy sel dari Excel membawa format bitmap GAMBAR selain teks, jadi tanpa
 * cek target ini paste barcode dari Excel ke textarea ikut dicegat sebagai
 * paste gambar dan teksnya tidak pernah masuk. Bila targetnya kolom teks,
 * handler wajib mundur (tanpa preventDefault) supaya teks menempel biasa.
 */
export function isEditablePasteTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select")) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const editable = target.closest("[contenteditable]");
  return editable !== null && editable.getAttribute("contenteditable") !== "false";
}
