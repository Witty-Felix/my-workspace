// 用 ffmpeg 解码 icon-src/icon-v2.png 为 RGBA，做面积平均缩放 + 圆角/圆形蒙版，替换全套图标与启动页。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const res = path.join(mobileDir, 'android', 'app', 'src', 'main', 'res');
const srcPng = path.join(mobileDir, 'icon-src', 'icon-v2.png');
const SRC_N = 1024;

const raw = execFileSync('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-i', srcPng,
  '-vf', `scale=${SRC_N}:${SRC_N}:flags=lanczos`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'
], { maxBuffer: 64 * 1024 * 1024 });
if (raw.length !== SRC_N * SRC_N * 4) throw new Error('ffmpeg 解码尺寸不符');

// 四角平均色作为自适应图标背景色，保证系统裁切外圈后与背景严丝合缝
let r0 = 0, g0 = 0, b0 = 0, n0 = 0;
for (const [ox, oy] of [[0, 0], [SRC_N - 24, 0], [0, SRC_N - 24], [SRC_N - 24, SRC_N - 24]]) {
  for (let y = oy; y < oy + 24; y++) {
    for (let x = ox; x < ox + 24; x++) {
      const o = (y * SRC_N + x) * 4;
      r0 += raw[o]; g0 += raw[o + 1]; b0 += raw[o + 2]; n0++;
    }
  }
}
const hex = '#' + [r0, g0, b0].map((v) => Math.round(v / n0).toString(16).padStart(2, '0').toUpperCase()).join('');
console.log('采样背景色：', hex);
fs.writeFileSync(path.join(res, 'values', 'ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${hex}</color>\n</resources>\n`, 'utf8');
const bgRgb = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16), 255];

function encodePng(file, w, h, rgba) {
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c;
  });
  const crc32 = (buf) => { let c = -1; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const scan = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { scan[y * (w * 4 + 1)] = 0; rgba.copy(scan, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(scan)), chunk('IEND', Buffer.alloc(0))
  ]));
}

// 面积平均缩放 + 可选蒙版（mode: square / round / full）
function makeIcon(size, mode) {
  const out = Buffer.alloc(size * size * 4);
  const scale = SRC_N / size;
  const radius = size * 0.22;
  const sdRoundBox = (x, y) => {
    const qx = Math.abs(x) - size / 2 + radius, qy = Math.abs(y) - size / 2 + radius;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * scale), x1 = Math.min(SRC_N, Math.ceil((x + 1) * scale));
      const y0 = Math.floor(y * scale), y1 = Math.min(SRC_N, Math.ceil((y + 1) * scale));
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const o = (sy * SRC_N + sx) * 4;
          sr += raw[o]; sg += raw[o + 1]; sb += raw[o + 2]; cnt++;
        }
      }
      let a = 255;
      if (mode === 'round') {
        const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) - size / 2;
        a = Math.max(0, Math.min(1, 0.5 - d)) * 255;
      } else if (mode === 'square') {
        const d = sdRoundBox(x + 0.5 - size / 2, y + 0.5 - size / 2);
        a = Math.max(0, Math.min(1, 0.5 - d)) * 255;
      }
      const o = (y * size + x) * 4;
      out[o] = sr / cnt; out[o + 1] = sg / cnt; out[o + 2] = sb / cnt; out[o + 3] = a;
    }
  }
  return out;
}

const launcherSizes = { 'mipmap-mdpi': 48, 'mipmap-hdpi': 72, 'mipmap-xhdpi': 96, 'mipmap-xxhdpi': 144, 'mipmap-xxxhdpi': 192 };
for (const [dir, s] of Object.entries(launcherSizes)) {
  encodePng(path.join(res, dir, 'ic_launcher.png'), s, s, makeIcon(s, 'square'));
  encodePng(path.join(res, dir, 'ic_launcher_round.png'), s, s, makeIcon(s, 'round'));
}
// 自适应图标前景：背景铺满画布（与 background 色一致），原图缩至中央 80%，
// 使纸卡主体（52%×0.8≈41.6% 宽，对角半径≈29.4%）完整落入 66/108 安全圆（半径 30.55%）内不被圆形裁角。
function makeForeground(size) {
  const innerSize = Math.round(size * 0.8);
  const inner = makeIcon(innerSize, 'full');
  const out = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) out.set(bgRgb, i * 4);
  const off = Math.floor((size - innerSize) / 2);
  for (let y = 0; y < innerSize; y++) {
    for (let x = 0; x < innerSize; x++) {
      const so = (y * innerSize + x) * 4;
      const doff = ((off + y) * size + (off + x)) * 4;
      for (let c = 0; c < 3; c++) out[doff + c] = inner[so + c];
      out[doff + 3] = 255;
    }
  }
  return out;
}
const fgSizes = { 'mipmap-mdpi': 108, 'mipmap-hdpi': 162, 'mipmap-xhdpi': 216, 'mipmap-xxhdpi': 324, 'mipmap-xxxhdpi': 432 };
for (const [dir, s] of Object.entries(fgSizes)) {
  encodePng(path.join(res, dir, 'ic_launcher_foreground.png'), s, s, makeForeground(s));
}

// 启动页：统一用新图标背景色，居中放一枚小尺寸圆角图标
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
  const badgeSize = Math.round(Math.min(w, h) * 0.30);
  const badge = makeIcon(badgeSize, 'square');
  const canvas = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) canvas.set(bgRgb, i * 4);
  const ox = Math.round((w - badgeSize) / 2), oy = Math.round((h - badgeSize) / 2);
  for (let y = 0; y < badgeSize; y++) {
    for (let x = 0; x < badgeSize; x++) {
      const so = (y * badgeSize + x) * 4, a = badge[so + 3] / 255;
      if (!a) continue;
      const doff = ((oy + y) * w + (ox + x)) * 4;
      for (let c = 0; c < 3; c++) canvas[doff + c] = Math.round(badge[so + c] * a + canvas[doff + c] * (1 - a));
    }
  }
  encodePng(file, w, h, canvas);
}
console.log('全套新图标与启动页替换完成');
