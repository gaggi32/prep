/**
 * Draws the app icon and writes app-icon.png (1024 px), and the tray's
 * (src-tauri/tray.png), with nothing but Node.
 *
 *     node scripts/make-icon.mjs
 *     npx tauri icon app-icon.png     # fans it out into src-tauri/icons/
 *
 * Two sheets on a paper tile: one behind, askew, in soft plum, and the top one
 * in plum with a check mark. Every shape is a signed distance field, which
 * antialiases cleanly at one sample per pixel.
 *
 * The tray's is the same two sheets without the tile, in black and
 * see-through: macOS colours it itself, and on Windows lib.rs makes it white
 * on a dark taskbar.
 */

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 1024;

const PAPER = [246, 244, 239];
const EDGE = [214, 207, 196];
const PLUM = [107, 74, 122];
const SOFT = [190, 167, 201];

/** Signed distance to a rounded box centred at (cx, cy), half size (hw, hh), turned by `deg`. */
function box(x, y, cx, cy, hw, hh, r, deg = 0) {
  const a = (-deg * Math.PI) / 180;
  const dx = x - cx;
  const dy = y - cy;
  const qx = Math.abs(dx * Math.cos(a) - dy * Math.sin(a)) - hw + r;
  const qy = Math.abs(dx * Math.sin(a) + dy * Math.cos(a)) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Signed distance to a round-ended line of half width `w`. */
function line(x, y, ax, ay, bx, by, w) {
  const vx = bx - ax;
  const vy = by - ay;
  const t = Math.min(1, Math.max(0, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy)));
  return Math.hypot(x - ax - t * vx, y - ay - t * vy) - w;
}

const cover = (d) => Math.min(1, Math.max(0, 0.5 - d));

function draw() {
  const px = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let c = [0, 0, 0];
      let a = 0;
      const paint = (col, alpha) => {
        if (alpha <= 0) return;
        const na = alpha + a * (1 - alpha);
        c = c.map((v, i) => (col[i] * alpha + v * a * (1 - alpha)) / (na || 1));
        a = na;
      };

      // Tile (macOS-style inset so it sits well beside other icons), with a
      // thin edge so the paper holds its shape on a white background.
      const tile = box(x, y, 512, 512, 432, 432, 190);
      paint(EDGE, cover(tile));
      paint(PAPER, cover(tile + 10));
      // Back sheet, askew; then the top sheet with a paper gap round it.
      paint(SOFT, cover(box(x, y, 566, 498, 196, 262, 40, 10)));
      const top = box(x, y, 470, 524, 200, 266, 42);
      paint(PAPER, cover(top - 16));
      paint(PLUM, cover(top));
      // The check mark, one stroke.
      const check = Math.min(line(x, y, 372, 532, 444, 606, 30), line(x, y, 444, 606, 574, 446, 30));
      paint(PAPER, cover(check));

      const o = (y * SIZE + x) * 4;
      px[o] = Math.round(c[0]);
      px[o + 1] = Math.round(c[1]);
      px[o + 2] = Math.round(c[2]);
      px[o + 3] = Math.round(a * 255);
    }
  }
  return px;
}

const TRAY = 64;
/** How much of the drawing above it shows, round its middle. */
const VIEW = 610;

function drawTray() {
  const px = Buffer.alloc(TRAY * TRAY * 4);
  const unit = VIEW / TRAY;
  for (let j = 0; j < TRAY; j++) {
    for (let i = 0; i < TRAY; i++) {
      const x = 516 + (i + 0.5 - TRAY / 2) * unit;
      const y = 512 + (j + 0.5 - TRAY / 2) * unit;
      const at = (d) => cover(d / unit);
      const top = box(x, y, 470, 524, 200, 266, 42);
      // Bolder than above: it is shown at 16 px.
      const check = Math.min(line(x, y, 366, 532, 442, 610, 40), line(x, y, 442, 610, 580, 442, 40));
      const back = 0.5 * at(box(x, y, 566, 498, 196, 262, 40, 10)) * (1 - at(top - 30));
      const sheet = at(top) * (1 - at(check));
      px[(j * TRAY + i) * 4 + 3] = Math.round(Math.max(back, sheet) * 255);
    }
  }
  return px;
}

// ---- PNG encoding -------------------------------------------------------------

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function writePng(out, px, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  writeFileSync(
    out,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw, { level: 9 })),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
  console.log(`wrote ${out}`);
}

writePng(resolve(ROOT, 'app-icon.png'), draw(), SIZE);
writePng(resolve(ROOT, 'src-tauri/tray.png'), drawTray(), TRAY);
