import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeBase64Prefix, readImageDimensions } from '../dist/lib.mjs';

test('readImageDimensions parses PNG IHDR dimensions cleanly', () => {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false); // IHDR length
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, 1280, false);
  view.setUint32(20, 720, false);

  assert.deepEqual(readImageDimensions(buf), { width: 1280, height: 720 });
});

test('readImageDimensions parses JPEG SOF0/SOF2 dimensions after APP0/APP1 metadata segments', () => {
  // SOI + APP0 (length 16) + SOF0 (1920x1080)
  const jpeg = new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x08, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, // APP0 len=8 (6 payload bytes)
    0xff, 0xe1, 0x00, 0x06, 0x45, 0x78, 0x69, 0x66, // APP1 len=6 (4 payload bytes)
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03, 0x01, 0x11, 0x00, // SOF0: h=1080 (0x0438), w=1920 (0x0780)
    0xff, 0xd9, // EOI
  ]);
  assert.deepEqual(readImageDimensions(jpeg), { width: 1920, height: 1080 });

  // Progressive JPEG (SOF2 = 0xC2)
  const prog = new Uint8Array(jpeg);
  prog[21] = 0xc2;
  assert.deepEqual(readImageDimensions(prog), { width: 1920, height: 1080 });

  // Base64 prefix decode aligns safely to 4-char boundary
  const b64 = Buffer.from(jpeg).toString('base64');
  const decoded = decodeBase64Prefix(b64, 32768);
  assert.deepEqual(readImageDimensions(decoded), { width: 1920, height: 1080 });
});

test('readImageDimensions returns null on truncated or unknown buffers', () => {
  assert.equal(readImageDimensions(new Uint8Array([1, 2, 3])), null);
  assert.equal(readImageDimensions(new Uint8Array(30)), null);
});
