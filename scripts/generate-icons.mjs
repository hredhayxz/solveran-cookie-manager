/**
 * Generates the Solveran Cookie Manager brand icons (16/32/48/128 px PNGs)
 * with zero dependencies: a tiny software rasterizer + a minimal PNG encoder.
 *
 * Design: Google-Blue rounded square, white cookie disc with "chip" dots.
 * Output is fully deterministic (no randomness) so the committed PNGs are
 * stable across regenerations.
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const SIZES = [16, 32, 48, 128];

const BG = [11, 87, 208]; // #0B57D0 — Google Blue primary
const COOKIE = [255, 255, 255]; // white cookie disc
const CHIP = [11, 87, 208]; // chip dots punched in the background color

// Chip positions relative to the cookie center (unit-disc coords): [x, y, radius]
const CHIPS = [
  [-0.34, -0.3, 0.16],
  [0.36, -0.14, 0.12],
  [-0.06, 0.32, 0.14],
  [0.3, 0.4, 0.1],
  [-0.44, 0.16, 0.1],
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function insideRoundedRect(x, y, size, radius) {
  const cx = clamp(x, radius, size - radius);
  const cy = clamp(y, radius, size - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function insideCircle(px, py, cx, cy, r) {
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

/** Resolves one device pixel to [r, g, b, a] via supersampled geometry. */
function sample(x, y, size) {
  const radius = size * 0.2;
  if (!insideRoundedRect(x, y, size, radius)) return [0, 0, 0, 0];
  const center = size / 2;
  const cookieR = size * 0.34;
  if (!insideCircle(x, y, center, center, cookieR)) return [...BG, 255];
  for (const [ox, oy, or] of CHIPS) {
    const cx = center + ox * cookieR;
    const cy = center + oy * cookieR;
    if (insideCircle(x, y, cx, cy, or * cookieR)) return [...CHIP, 255];
  }
  return [...COOKIE, 255];
}

function render(size) {
  const SS = 4; // supersampling factor — anti-aliases the disc/roundrect edges
  const rows = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(size * 4 + 1);
    row[0] = 0; // PNG filter type: None
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const [sr, sg, sb, sa] = sample(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS, size);
          r += sr * sa;
          g += sg * sa;
          b += sb * sa;
          a += sa;
        }
      }
      const o = 1 + px * 4;
      if (a > 0) {
        row[o] = Math.round(r / a);
        row[o + 1] = Math.round(g / a);
        row[o + 2] = Math.round(b / a);
      }
      // a is the SUM of 0-255 sample alphas; the average is already 0-255.
      row[o + 3] = Math.round(a / (SS * SS));
    }
    rows.push(row);
  }
  return Buffer.concat(rows);
}

// ---------- Minimal PNG encoder (IHDR + IDAT + IEND, RGBA8) ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(size, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, render(size));
  writeFileSync(join(OUT_DIR, `icon${size}.png`), png);
  console.log(`icon${size}.png — ${png.length} bytes`);
}
