/**
 * What kind of picture some bytes are, judged by how they begin. Null when they are none.
 *
 * The picture proxies pass bytes from elsewhere on, from the app's own origin. The type that
 * comes with them is only a claim, and what isn't a picture has no business there.
 */
export function rasterTypeOf(bytes: Buffer): string | null {
  const text = (from: number, to: number) => bytes.toString('latin1', from, to);
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (text(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(text(0, 6))) return 'image/gif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
  // A box with its length in front, then its name and the formats it holds. The zeros of the
  // length are part of the check: `[  "ftypavif"]` is JSON.
  if (text(0, 2) === '\0\0' && text(4, 8) === 'ftyp') {
    return /avi[fs]/.test(text(8, bytes.readUInt16BE(2))) ? 'image/avif' : null;
  }
  return null;
}
