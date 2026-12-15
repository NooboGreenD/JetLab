#!/usr/bin/env node
/**
 * Генерирует SVG-фон со «штрихами» в стиле постера JetLab:
 * вертикальные глитч-полосы красного, жёлтого, белого и синего на чёрном.
 * Запуск: npm run generate:streaks
 */
const fs = require('fs');
const path = require('path');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BANDS = [
  { id: 'red', cx: 0.155, hw: 0.085, hue: 315, sat: 100, light: [34, 56], hot: '#f075e8', hotLight: '#d946ef' },
  { id: 'yellow', cx: 0.35, hw: 0.075, hue: 49, sat: 100, light: [46, 66], hot: '#fff37a', hotLight: '#d9b400' },
  { id: 'white', cx: 0.545, hw: 0.075, hue: 0, sat: 0, light: [66, 96], hot: '#ffffff', hotLight: '#141416', lightLight: [30, 62] },
  { id: 'blue', cx: 0.775, hw: 0.1, hue: 190, sat: 100, light: [42, 62], hot: '#6adff5', hotLight: '#0e9dc4' },
];

/* Светлая тема сайта: белый фон — «нейтральная» полоса становится тёмной,
   глитч-надрезы белые, горячие линии контрастнее. */
function lightBand(b) {
  return Object.assign({}, b, {
    light: b.lightLight || b.light,
    hot: b.hotLight || b.hot,
  });
}

function genStreaks({ W, H, seed, lineCount, title, light = true }) {
  const rnd = mulberry32(seed);
  const parts = [];
  const bands = light ? BANDS.map(lightBand) : BANDS;

  for (const band of bands) {
    const cx = band.cx * W;
    const hw = band.hw * W;
    const n = Math.round(lineCount * (band.hw / 0.085));

    // основные линии (плотнее к центру полосы)
    for (let i = 0; i < n; i++) {
      const u = (rnd() * 2 - 1);
      const biased = Math.sign(u) * Math.pow(Math.abs(u), 1.6);
      const x = cx + biased * hw;
      const w = 1 + Math.pow(rnd(), 2.2) * 7;
      const dist = Math.abs(x - cx) / hw;
      const L = band.light[0] + (band.light[1] - band.light[0]) * (1 - dist) * (0.45 + rnd() * 0.55);
      const op = (0.3 + 0.7 * (1 - dist)) * (0.5 + rnd() * 0.5);
      const color = `hsl(${band.hue} ${band.sat}% ${L.toFixed(1)}%)`;
      const y0 = rnd() * H * 0.16;
      const total = H - y0;
      const segs = 1 + Math.floor(rnd() * 3.4); // 1..4 сегмента с разрывами
      let y = y0;
      for (let s = 0; s < segs; s++) {
        const remain = segs - s;
        const gap = s === 0 ? 0 : rnd() * 14;
        y += gap;
        const segH = ((total - (y - y0)) / remain) * (0.55 + rnd() * 0.45);
        if (segH > 2) {
          parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${segH.toFixed(1)}" fill="${color}" opacity="${op.toFixed(2)}"/>`);
        }
        y += segH;
        if (y >= H) break;
      }
    }

    // редкие «горячие» яркие линии
    for (let i = 0; i < Math.round(n * 0.06); i++) {
      const x = cx + (rnd() * 2 - 1) * hw * 0.9;
      const w = 1 + rnd() * 2.4;
      const y0 = rnd() * H * 0.25;
      const h = (H - y0) * (0.4 + rnd() * 0.6);
      parts.push(`<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${band.hot}" opacity="${(0.55 + rnd() * 0.45).toFixed(2)}"/>`);
    }

    // разрежённая «россыпь» за краями полосы
    for (let i = 0; i < Math.round(n * 0.35); i++) {
      const side = rnd() < 0.5 ? -1 : 1;
      const x = cx + side * (hw * (0.75 + rnd() * 0.75));
      const w = 1 + rnd() * 2;
      const y0 = rnd() * H * 0.4;
      const h = (H - y0) * (0.25 + rnd() * 0.75);
      const L = band.light[0] + rnd() * (band.light[1] - band.light[0]);
      parts.push(`<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="hsl(${band.hue} ${band.sat}% ${L.toFixed(1)}%)" opacity="${(0.12 + rnd() * 0.35).toFixed(2)}"/>`);
    }

    // чёрные надрезы — глитч-фрагментация
    for (let i = 0; i < Math.round(n * 0.5); i++) {
      const x = cx + (rnd() * 2 - 1) * hw * 1.05;
      const y = rnd() * H;
      const w = 2 + rnd() * 34;
      const h = 1 + rnd() * 14;
      parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${light ? '#ffffff' : '#000'}" opacity="${(0.55 + rnd() * 0.45).toFixed(2)}"/>`);
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">
<title>${title}</title>
<rect width="${W}" height="${H}" fill="${light ? '#ffffff' : '#050505'}"/>
<g>${parts.join('\n')}</g>
</svg>`;
  return svg;
}

const outDir = path.join(__dirname, '..', 'public', 'img');
fs.mkdirSync(outDir, { recursive: true });

const hero = genStreaks({ W: 1920, H: 1200, seed: 20260601, lineCount: 300, title: 'JetLab streaks' });
fs.writeFileSync(path.join(outDir, 'streaks.svg'), hero);

const strip = genStreaks({ W: 1920, H: 220, seed: 777001, lineCount: 190, title: 'JetLab strip' });
fs.writeFileSync(path.join(outDir, 'strip.svg'), strip);

console.log('OK: public/img/streaks.svg, public/img/strip.svg');
