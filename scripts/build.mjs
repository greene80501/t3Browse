import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const extDistDir = path.join(distDir, 'extension');
const iconsDir = path.join(extDistDir, 'icons');

const FALLBACK_PORTS = [19222, 19223, 19224, 19225, 19226];
const EXPECTED_EXT_ID = 'pplcngbjkpoaepebfomnbdonkfklbend';

function computeChromeExtensionId(base64SpkiKey) {
  const der = Buffer.from(base64SpkiKey, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  const alphabet = 'abcdefghijklmnop';
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += alphabet[(hash[i] >> 4) & 0xf] + alphabet[hash[i] & 0xf];
  }
  return id;
}

function getOrCreateToken() {
  const envToken = process.env.T3BROWSE_TOKEN?.trim();
  if (envToken) return envToken;
  const dataDir = process.env.T3BROWSE_HOME?.trim()
    ? path.resolve(process.env.T3BROWSE_HOME.trim())
    : path.join(os.homedir(), '.t3browse');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dataDir, 'token');
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, token + '\n', { mode: 0o600 });
  return token;
}

// Pure-Node PNG encoder for crisp extension icons
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function generateIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const rCorner = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      // Rounded square SDF
      const qx = Math.abs(x - cx) - (size / 2 - rCorner - 0.5);
      const qy = Math.abs(y - cy) - (size / 2 - rCorner - 0.5);
      const distSq = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - rCorner;
      if (distSq > 0.5) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
        continue;
      }

      // Base sleek slate-to-indigo gradient
      const t = (x + y) / (2 * size);
      let r = Math.round(15 + t * 25);
      let g = Math.round(23 + t * 55);
      let b = Math.round(58 + t * 115);
      let a = 255;

      // Outer ring in bright cyan/sky
      const dCenter = Math.hypot(x - cx, y - cy);
      const outerR = size * 0.34;
      const innerR = size * 0.23;
      if (dCenter <= outerR && dCenter >= innerR) {
        r = 56;
        g = 189;
        b = 248;
      }

      // Center pilot dot in emerald
      if (dCenter <= size * 0.13) {
        r = 52;
        g = 211;
        b = 153;
      }

      // Top-right pointer notch
      const dx = x - cx;
      const dy = y - cy;
      if (dx > 0 && dy < 0 && Math.abs(dx + dy) < size * 0.08 && dCenter < size * 0.36) {
        r = 248;
        g = 250;
        b = 252;
      }

      if (distSq > -0.5) {
        a = Math.max(0, Math.min(255, Math.round((0.5 - distSq) * 255)));
      }
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }

  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: None
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function computeSourceBuildHash(srcDir) {
  const hash = crypto.createHash('sha256');
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'icons') continue;
        walk(full);
      } else if (/\.(ts|json|html)$/.test(e.name)) {
        const rel = path.relative(srcDir, full).replace(/\\/g, '/');
        hash.update(rel + '\n');
        hash.update(fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'));
        hash.update('\n');
      }
    }
  };
  walk(srcDir);
  return hash.digest('hex').slice(0, 12);
}

async function main() {
  fs.mkdirSync(iconsDir, { recursive: true });
  const buildHash = computeSourceBuildHash(path.join(rootDir, 'src'));

  // 1. Validate pinned manifest key
  const manifestPath = path.join(rootDir, 'src', 'extension', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const derivedId = computeChromeExtensionId(manifest.key);
  if (derivedId !== EXPECTED_EXT_ID) {
    throw new Error(`Manifest key derived ID (${derivedId}) does not match expected (${EXPECTED_EXT_ID})`);
  }

  // 2. Build single-source-of-truth content-ops IIFE first so BOTH extension (Quiet Mode)
  //    and daemon (CDP/OOPiF fallback) execute the exact same compiled DOM engine!
  const contentOpsBuild = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'extension', 'content-ops.ts')],
    bundle: true,
    minify: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'chrome120',
    sourcemap: false,
  });
  const contentOpsCode = contentOpsBuild.outputFiles[0].text;
  fs.writeFileSync(path.join(extDistDir, 'content-ops.js'), contentOpsCode, 'utf8');

  const buildDefine = {
    __T3BROWSE_BUILD_HASH__: JSON.stringify(buildHash),
    __T3BROWSE_CONTENT_OPS_JS__: JSON.stringify(contentOpsCode),
  };

  // 3. Bundle CLI / Daemon / MCP Node entrypoint + programmatic library export
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'bin.ts')],
    outfile: path.join(distDir, 'bin.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
    define: buildDefine,
  });

  // Thin standalone MCP stdio entrypoint (no daemon, ws, BrowserEngine, or content-ops bundle -> faster cold start!)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'mcp-bin.ts')],
    outfile: path.join(distDir, 'mcp.mjs'),
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: false,
    define: {
      __T3BROWSE_BUILD_HASH__: JSON.stringify(buildHash),
    },
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'index.ts')],
    outfile: path.join(distDir, 'lib.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
    define: buildDefine,
  });

  // 3b. Write build hash next to dist/bin.mjs so long-lived MCP processes compare against disk, not stale memory
  fs.writeFileSync(path.join(distDir, 'build-hash.txt'), buildHash + '\n', 'utf8');

  // 4. Bundle Chrome MV3 extension background worker & popup
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'extension', 'background.ts')],
    outfile: path.join(extDistDir, 'background.js'),
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'chrome120',
    external: ['./runtime-config.js'],
    sourcemap: true,
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'extension', 'popup.ts')],
    outfile: path.join(extDistDir, 'popup.js'),
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'chrome120',
    sourcemap: false,
  });

  // 4. Copy manifest & popup HTML
  fs.copyFileSync(manifestPath, path.join(extDistDir, 'manifest.json'));
  fs.copyFileSync(path.join(rootDir, 'src', 'extension', 'popup.html'), path.join(extDistDir, 'popup.html'));

  // 5. Copy brand PNG icons (falls back to procedural PNG if source icons are absent)
  const srcIconsDir = path.join(rootDir, 'src', 'extension', 'icons');
  for (const size of [16, 32, 48, 128]) {
    const srcIcon = path.join(srcIconsDir, `icon${size}.png`);
    const dstIcon = path.join(iconsDir, `icon${size}.png`);
    if (fs.existsSync(srcIcon)) {
      fs.copyFileSync(srcIcon, dstIcon);
    } else {
      fs.writeFileSync(dstIcon, generateIconPng(size));
    }
  }

  // 6. Bake local auto-auth runtime config (gitignored inside dist/)
  const token = getOrCreateToken();
  const port = Number(process.env.T3BROWSE_PORT || FALLBACK_PORTS[0]);
  const ports = [port, ...FALLBACK_PORTS.filter((p) => p !== port)];
  const runtimeConfig = `// Auto-generated by scripts/build.mjs — local machine secret, do not commit.\nexport const RUNTIME_CONFIG = ${JSON.stringify({ token, port, ports }, null, 2)};\n`;
  fs.writeFileSync(path.join(extDistDir, 'runtime-config.js'), runtimeConfig, { mode: 0o600 });

  console.log(`Built t3Browse -> ${distDir}`);
  console.log(`  Build hash:   ${buildHash}`);
  console.log(`  Extension ID: ${derivedId}`);
  console.log(`  Extension:    ${extDistDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
