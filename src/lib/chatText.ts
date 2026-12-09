/**
 * Teks balasan chat: model kadang tetap menulis **tebal** walau prompt sudah
 * melarang markdown. Widget menampilkan teks polos, jadi pecah teks menjadi
 * segmen biasa/tebal supaya `**...**` tidak tampil mentah di layar.
 * Fungsi ini murni (tanpa DOM) dan di-unit-test.
 */

export interface TextSegment {
  text: string;
  bold: boolean;
}

/** Pecah teks pada penanda `**tebal**`; penanda yang tidak berpasangan dibiarkan apa adanya. */
export function parseBoldSegments(text: string): TextSegment[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  const segments: TextSegment[] = [];
  for (const part of parts) {
    if (!part) continue;
    const bold = part.match(/^\*\*([^*]+)\*\*$/);
    if (bold) {
      segments.push({ text: bold[1], bold: true });
    } else {
      segments.push({ text: part, bold: false });
    }
  }
  return segments.length > 0 ? segments : [{ text, bold: false }];
}
