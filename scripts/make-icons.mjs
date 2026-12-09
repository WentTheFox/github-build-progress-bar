/*
 * Generates the extension icons as PNGs without any image dependency.
 * Run with: node scripts/make-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'src/icons');
const SIZES = [16, 32, 48, 128];
const SS = 4; // supersampling factor

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function roundedRectDistance(x, y, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(x - cx) - (halfW - radius);
  const dy = Math.abs(y - cy) - (halfH - radius);
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - radius;
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

/** Paints one supersampled frame and averages it down to `size`. */
function render(size) {
  const big = size * SS;
  const frame = new Float32Array(big * big * 4); // premultiplied RGBA, 0..1

  const cx = big / 2;
  const cy = big / 2;
  const half = big * 0.46;
  const radius = big * 0.24;

  // Bar geometry (relative to the icon).
  const barHalfW = big * 0.27;
  const barHalfH = big * 0.075;
  const barY = big * 0.62;
  const progress = 0.62;

  const top = [0.24, 0.55, 0.98];
  const bottom = [0.08, 0.34, 0.78];
  const white = [1, 1, 1];

  for (let py = 0; py < big; py += 1) {
    for (let px = 0; px < big; px += 1) {
      const i = (py * big + px) * 4;
      const x = px + 0.5;
      const y = py + 0.5;

      // Background tile.
      if (roundedRectDistance(x, y, cx, cy, half, half, radius) <= 0) {
        const t = y / big;
        frame[i] = mix(top[0], bottom[0], t);
        frame[i + 1] = mix(top[1], bottom[1], t);
        frame[i + 2] = mix(top[2], bottom[2], t);
        frame[i + 3] = 1;
      }

      const inTrack = roundedRectDistance(x, y, cx, barY, barHalfW, barHalfH, barHalfH) <= 0;
      if (inTrack) {
        // Track: translucent white.
        frame[i] = mix(frame[i], 1, 0.32);
        frame[i + 1] = mix(frame[i + 1], 1, 0.32);
        frame[i + 2] = mix(frame[i + 2], 1, 0.32);
      }

      const fillHalfW = barHalfW * progress;
      const fillCx = cx - barHalfW + fillHalfW;
      const inFill = roundedRectDistance(x, y, fillCx, barY, fillHalfW, barHalfH, barHalfH) <= 0;
      if (inFill) {
        frame[i] = white[0];
        frame[i + 1] = white[1];
        frame[i + 2] = white[2];
        frame[i + 3] = 1;
      }
    }
  }

  // Downsample.
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const i = ((y * SS + sy) * big + (x * SS + sx)) * 4;
          r += frame[i];
          g += frame[i + 1];
          b += frame[i + 2];
          a += frame[i + 3];
        }
      }
      const n = SS * SS;
      a /= n;
      const o = (y * size + x) * 4;
      // Un-premultiply so semi-transparent edges keep their colour.
      out[o] = a > 0 ? Math.round((r / n / a) * 255) : 0;
      out[o + 1] = a > 0 ? Math.round((g / n / a) * 255) : 0;
      out[o + 2] = a > 0 ? Math.round((b / n / a) * 255) : 0;
      out[o + 3] = Math.round(a * 255);
    }
  }
  return out;
}

await mkdir(outDir, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, size, render(size));
  await writeFile(resolve(outDir, `icon-${size}.png`), png);
  console.log(`wrote src/icons/icon-${size}.png (${png.length} bytes)`);
}
