/**
 * Генератор PNG-иконок PWA (без внешних зависимостей): simple PNG
 * (colour type 6, RGBA) через zlib + CRC32. Рисует фирменные «полосы»
 * логотипа JetLab на тёмном фоне — как в экране входа админки.
 *
 * Запуск: node scripts/gen-pwa-icons.js → public/img/icon-192.png,
 *         public/img/icon-512.png (артефакты коммитятся в репозиторий).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const BG = [18, 18, 20, 255];      // --panel
const BARS = [
  [220, 38, 38, 255],   // --red
  [255, 232, 0, 255],   // --yellow
  [58, 58, 58, 255],    // --gray
  [59, 130, 246, 255],  // --blue
];

function drawIcon(size) {
  const img = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    img[i * 4] = BG[0]; img[i * 4 + 1] = BG[1]; img[i * 4 + 2] = BG[2]; img[i * 4 + 3] = BG[3];
  }
  const n = BARS.length;
  const gap = Math.round(size * 0.055);
  const barW = Math.round(size * 0.135);
  const totalW = n * barW + (n - 1) * gap;
  const x0 = Math.round((size - totalW) / 2);
  const barH = Math.round(size * 0.42);
  const y0 = Math.round((size - barH) / 2);
  const r = Math.round(barW * 0.28); // скругление верх/низ

  const put = (x, y, c) => {
    const o = (y * size + x) * 4;
    img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; img[o + 3] = c[3];
  };
  BARS.forEach((c, bi) => {
    const bx = x0 + bi * (barW + gap);
    for (let y = y0; y < y0 + barH; y++) {
      for (let x = bx; x < bx + barW; x++) {
        // скруглённые углы (простая квадратная маска)
        const dx = Math.min(x - bx, bx + barW - 1 - x);
        const dy = Math.min(y - y0, y0 + barH - 1 - y);
        if (dx + dy < r && (r - dx) * (r - dx) + (r - dy) * (r - dy) > r * r) continue;
        put(x, y, c);
      }
    }
  });
  return encodePNG(size, size, img);
}

const outDir = path.join(__dirname, '..', 'public', 'img');
for (const size of [192, 512]) {
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, drawIcon(size));
  console.log('записан', file);
}
