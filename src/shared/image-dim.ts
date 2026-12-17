/**
 * Fast, zero-dependency PNG/JPEG header dimension reader for skipping unnecessary
 * OffscreenCanvas decode/re-encode when a screenshot is already within maxDim.
 */
export function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;

  // PNG: 8-byte signature + IHDR length(4) + 'IHDR'(4) + width(4) + height(4)
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
    return null;
  }

  // JPEG: SOI (FF D8) followed by marker segments until SOF0..SOF15 (excluding DHT/JPG/DAC)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 3 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) break;
      const marker = bytes[i++]!;

      // Standalone markers with no payload length
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS (scan data starts)
      if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;

      if (i + 1 >= bytes.length) break;
      const segLen = (bytes[i]! << 8) | bytes[i + 1]!;
      if (segLen < 2 || i + segLen > bytes.length) break;

      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof) {
        if (i + 6 >= bytes.length) break;
        const height = (bytes[i + 3]! << 8) | bytes[i + 4]!;
        const width = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        if (width > 0 && height > 0) return { width, height };
        return null;
      }

      i += segLen;
    }
  }

  return null;
}

export function decodeBase64Prefix(base64: string, maxBase64Chars?: number): Uint8Array {
  let slice = maxBase64Chars && base64.length > maxBase64Chars ? base64.slice(0, maxBase64Chars) : base64;
  // Align prefix to 4-char base64 boundary so atob() never throws on partial chunks
  if (maxBase64Chars && slice.length < base64.length) {
    slice = slice.slice(0, slice.length - (slice.length % 4));
  }
  const bin = atob(slice);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
