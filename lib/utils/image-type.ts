/**
 * Identifies an image by its leading bytes and returns its media type, or null
 * when the data is not a supported image.
 *
 * Camera images are served from the Signal K server's own origin, so what a
 * camera claims to send must not be trusted: HTML or SVG labelled as an image
 * could run scripts with the user's Signal K session. Conversely, some cameras
 * send perfectly good JPEGs labelled as application/octet-stream.
 */
export function detectImageType(data: Buffer): string | null {
  const startsWith = (...bytes: number[]): boolean => (
    data.length > bytes.length && bytes.every((byte, index) => data[index] === byte)
  );
  if (startsWith(0xff, 0xd8, 0xff)) {
    return 'image/jpeg';
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return 'image/png';
  }
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) {
    return 'image/gif';
  }
  return data.toString('latin1', 0, 2) === 'BM' && data.length > 26 ? 'image/bmp' : null;
}
