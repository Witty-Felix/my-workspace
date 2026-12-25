// 纯 Node 生成 PNG 图标与启动页（zlib + 自写 CRC32 / 4x 超采样多边形光栅化，不装任何图像库）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const res = path.resolve(here, '../android/app/src/main/res');

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function writePng(file, w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const out = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.writeFileSync(file, out);
}

// 星形归一化顶点（与网页 favicon 同一颗五角星 path）
const RAW = [[12, 2.6], [13.9, 8.8], [20.1, 10.7], [13.9, 12.6], [12, 18.8], [10.1, 12.6], [3.9, 10.7], [10.1, 8.8]]
  .map(([x, y]) => [(x - 12) / 8.1, (y - 10.7) / 8.1]);

function insidePoly(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function sdRoundBox(x, y, bx, by, r) {
  const qx = Math.abs(x) - bx + r, qy = Math.abs(y) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

const YELLOW = [245, 197, 24, 255];
const INK = [26, 26, 24, 255];
const PAPER = [228, 226, 219, 255];
const WHITE = [255, 255, 255, 255];
const CLEAR = [0, 0, 0, 0];

// shapes: [{ test(x,y), color }] 按顺序叠加（坐标为输出像素单位，采样带 4x 超采样）
function render(w, h, shapes, file) {
  const out = Buffer.alloc(w * h * 4);
  const S = 4;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const px = x + (sx + 0.5) / S, py = y + (sy + 0.5) / S;
          let cr = 0, cg = 0, cb = 0, ca = 0;
          for (const sh of shapes) {
            if (sh.test(px, py)) { cr = sh.color[0]; cg = sh.color[1]; cb = sh.color[2]; ca = sh.color[3]; }
          }
          r += cr; g += cg; b += cb; a += ca;
        }
      }
      const n = S * S;
      const o = (y * w + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  writePng(file, w, h, out);
}

const star = (cx, cy, r, color) => {
  const pts = RAW.map(([x, y]) => [cx + x * r, cy + y * r]);
  return { test: (px, py) => insidePoly(px, py, pts), color };
};
const bgBox = (size, color, rad) => ({
  test: (px, py) => sdRoundBox(px - size / 2, py - size / 2, size / 2, size / 2, rad) <= 0, color
});
const bgCircle = (size, color) => ({
  test: (px, py) => Math.hypot(px - size / 2, py - size / 2) <= size / 2, color
});

const launcherSizes = { 'mipmap-mdpi': 48, 'mipmap-hdpi': 72, 'mipmap-xhdpi': 96, 'mipmap-xxhdpi': 144, 'mipmap-xxxhdpi': 192 };
for (const [dir, s] of Object.entries(launcherSizes)) {
  render(s, s, [bgBox(s, YELLOW, s * 0.22), star(s / 2, s / 2, s * 0.30, INK)], path.join(res, dir, 'ic_launcher.png'));
  render(s, s, [bgCircle(s, YELLOW), star(s / 2, s / 2, s * 0.29, INK)], path.join(res, dir, 'ic_launcher_round.png'));
}
const fgSizes = { 'mipmap-mdpi': 108, 'mipmap-hdpi': 162, 'mipmap-xhdpi': 216, 'mipmap-xxhdpi': 324, 'mipmap-xxxhdpi': 432 };
for (const [dir, s] of Object.entries(fgSizes)) {
  render(s, s, [star(s / 2, s / 2, s * 0.24, INK)], path.join(res, dir, 'ic_launcher_foreground.png'));
}
render(96, 96, [star(48, 48, 38, WHITE)], path.join(res, 'drawable', 'ic_stat_notification.png'));

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name === 'splash.png') out.push(p);
  }
  return out;
}
for (const file of walk(res)) {
  const buf = fs.readFileSync(file);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  const r = Math.min(w, h) * 0.11;
  render(w, h, [{ test: () => true, color: PAPER }, star(w / 2, h / 2, r * 1.14, INK), star(w / 2, h / 2, r, YELLOW)], file);
}
console.log('图标与启动页已生成');
