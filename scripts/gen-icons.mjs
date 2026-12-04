// PWA 아이콘(PNG) 생성: 파비콘과 같은 그림(어두운 둥근 사각형 + '>_')을 의존성 없이 그린다.
// 사용: node scripts/gen-icons.mjs  → web/public/icons/*.png
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'public', 'icons');
const BG = [0x16, 0x16, 0x18];
const FG = [0xe8, 0xe8, 0xea];

// 32 단위 좌표계의 선(파비콘 SVG 와 같다): 'M8 11l5 5-5 5M15 22h9', 두께 2.4, 둥근 끝
const SEGS = [[8, 11, 13, 16], [13, 16, 8, 21], [15, 22, 24, 22]];
const HALF = 1.2;

function distSeg(px, py, [ax, ay, bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
// 둥근 사각형 안인지(0..32, 반지름 r)
function inRoundRect(x, y, r) {
  if (x < 0 || y < 0 || x > 32 || y > 32) return false;
  const cx = Math.max(r, Math.min(32 - r, x)), cy = Math.max(r, Math.min(32 - r, y));
  return Math.hypot(x - cx, y - cy) <= r;
}

/**
 * size: 픽셀 크기, opts.maskable: 배경을 꽉 채우고 그림을 안전 영역(가운데 80%) 안에 작게
 * opts.radius: 둥근 모서리(32 단위). 0 이면 사각형(애플 아이콘은 OS 가 깎는다)
 */
function render(size, { maskable = false, radius = 7 } = {}) {
  const SS = 4; // 안티에일리어싱용 표본 수(한 변)
  const scale = maskable ? 0.72 : 1; // 그림을 가운데로 줄이는 비율
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = ((x + (sx + 0.5) / SS) / size) * 32, v = ((y + (sy + 0.5) / SS) / size) * 32;
          const inside = maskable || radius === 0 ? true : inRoundRect(u, v, radius);
          if (!inside) continue;
          bg++;
          // 그림 좌표(가운데 기준으로 축소)
          const gu = 16 + (u - 16) / scale, gv = 16 + (v - 16) / scale;
          if (SEGS.some((s) => distSeg(gu, gv, s) <= HALF)) fg++;
        }
      }
      const n = SS * SS, a = bg / n, f = bg ? fg / bg : 0;
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(BG[c] + (FG[c] - BG[c]) * f);
      px[i + 3] = Math.round(a * 255);
    }
  }
  return png(size, size, px);
}

// ---- 최소 PNG 인코더(RGBA 8비트) ----
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT, { recursive: true });
const files = {
  'icon-192.png': render(192),
  'icon-512.png': render(512),
  'maskable-512.png': render(512, { maskable: true }),
  'apple-touch-icon.png': render(180, { radius: 0 }),
};
for (const [name, buf] of Object.entries(files)) {
  fs.writeFileSync(path.join(OUT, name), buf);
  console.log(`${name} ${buf.length}B`);
}
