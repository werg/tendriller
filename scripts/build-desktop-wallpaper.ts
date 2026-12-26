// Renders the Chronolog Desktop wallpapers (light dawn and dark night) as WebP.
// usage: node scripts/build-desktop-wallpaper.ts
// Output: docs/tutorial/templates/desktop/wallpaper-{light,dark}.webp
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';

const W = 2560;
const H = 1600;
const out = fileURLToPath(new URL('../docs/tutorial/templates/desktop/', import.meta.url));

function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A closed ridge filled down to the bottom edge, from a sum of sines.
function ridge(base: number, waves: Array<[number, number]>, seed: number): string {
  const r = rng(seed);
  const phases = waves.map(() => r() * Math.PI * 2);
  const pts: string[] = [];
  for (let x = -40; x <= W + 40; x += 16) {
    let y = base;
    waves.forEach(([amp, len], i) => { y += amp * Math.sin((x / len) * Math.PI * 2 + (phases[i] ?? 0)); });
    pts.push(`${x},${y.toFixed(1)}`);
  }
  return `M${pts.join(' L')} L${W + 40},${H + 10} L-40,${H + 10}Z`;
}

const PALETTES = {
  light: {
    sky: ['#b7ddd5', '#e9efdc', '#f8e6c5', '#f6c79f'],
    sun: '#fff4d6', sunCore: '#ffe3a6', sunGlow: .85,
    layers: ['#a9cdbf', '#77ad99', '#3f8a70', '#1f6a51', '#155440'],
    haze: '#fbf3e1', vineEdge: '#0d3a2a', vine: '#4ea67f', vineHi: '#a5e0bd', node: '#ef7f3f', nodeGlow: '#ffb27a', leaf: '#2f8a62',
    stars: 0,
  },
  dark: {
    sky: ['#040d10', '#0a1f22', '#13302c', '#2c3a29'],
    sun: '#f6eed8', sunCore: '#f3ead2', sunGlow: .32,
    layers: ['#13302d', '#0f2724', '#0c201c', '#091914', '#06120e'],
    haze: '#1c3a30', vineEdge: '#030c09', vine: '#2f8a62', vineHi: '#6ed39f', node: '#f3954f', nodeGlow: '#f3b544', leaf: '#2b7a56',
    stars: 260,
  },
} as const;

function svg(mode: 'light' | 'dark'): string {
  const p = PALETTES[mode];
  const r = rng(mode === 'dark' ? 7 : 3);
  const sunX = 1860;
  const sunY = mode === 'dark' ? 430 : 690;
  const stars = Array.from({ length: p.stars }, () => {
    const x = r() * W;
    const y = r() * H * .62;
    const s = r() ** 3 * 2.4 + .5;
    const o = .25 + r() * .7;
    return `<circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="${s.toFixed(2)}" fill="#fff8e7" opacity="${o.toFixed(2)}"/>`;
  }).join('');
  const layers = [
    ridge(905, [[60, 900], [28, 380], [10, 150]], 11),
    ridge(1010, [[70, 1100], [30, 460], [12, 170]], 12),
    ridge(1130, [[64, 1300], [26, 520], [9, 190]], 13),
    ridge(1265, [[56, 1500], [22, 610], [8, 220]], 14),
    ridge(1420, [[40, 1700], [18, 700]], 15),
  ];
  // The trunk of history, forking twice; nodes mark checkpoints.
  const trunk = 'M-60,1450 C320,1395 560,1500 900,1420 S1320,1300 1500,1330';
  const upper = 'M1500,1330 C1700,1290 1830,1180 2060,1170 S2420,1140 2640,1060';
  const lower = 'M1500,1330 C1720,1390 1960,1440 2240,1405 S2520,1360 2640,1380';
  const twig = 'M900,1420 C980,1340 1060,1300 1180,1290';
  const nodes: Array<[number, number]> = [[420, 1435], [900, 1420], [1180, 1290], [1500, 1330], [2060, 1170], [2240, 1405], [2470, 1110]];
  const leaves: Array<[number, number, number]> = [[260, 1418, -24], [640, 1455, 18], [1080, 1350, -40], [1320, 1318, 12], [1780, 1250, -32], [1960, 1435, 22], [2330, 1130, -20]];
  const leaf = ([x, y, a]: [number, number, number], i: number): string =>
    `<g transform="translate(${x} ${y}) rotate(${a + (i % 2 ? 180 : 0)})"><path d="M0,0 C18,-26 58,-30 84,-6 C58,10 22,12 0,0Z" fill="${p.leaf}" stroke="${p.vineEdge}" stroke-width="4"/><path d="M4,-1 C30,-10 52,-12 78,-6" stroke="${p.vineHi}" stroke-width="2.5" fill="none" opacity=".55"/></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${p.sky[0]}"/><stop offset=".38" stop-color="${p.sky[1]}"/>
      <stop offset=".62" stop-color="${p.sky[2]}"/><stop offset=".8" stop-color="${p.sky[3]}"/>
    </linearGradient>
    <radialGradient id="glow" cx="${sunX}" cy="${sunY}" r="900" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${p.sun}" stop-opacity="${p.sunGlow}"/><stop offset=".35" stop-color="${p.sun}" stop-opacity="${p.sunGlow * .35}"/>
      <stop offset="1" stop-color="${p.sun}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="haze" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${p.haze}" stop-opacity="0"/><stop offset="1" stop-color="${p.haze}" stop-opacity="${mode === 'dark' ? .25 : .5}"/>
    </linearGradient>
    <radialGradient id="node"><stop offset="0" stop-color="${p.nodeGlow}" stop-opacity=".75"/><stop offset="1" stop-color="${p.nodeGlow}" stop-opacity="0"/></radialGradient>
    <filter id="grain" x="0" y="0" width="100%" height="100%">
      <feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="4"/>
      <feColorMatrix values="0 0 0 0 .5  0 0 0 0 .5  0 0 0 0 .5  0 0 0 .07 0"/>
    </filter>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#sky)"/>
  ${stars}
  <rect width="${W}" height="${H}" fill="url(#glow)"/>
  <circle cx="${sunX}" cy="${sunY}" r="${mode === 'dark' ? 70 : 132}" fill="${p.sunCore}" opacity="${mode === 'dark' ? .95 : .9}"/>
  ${mode === 'dark' ? `<circle cx="${sunX + 26}" cy="${sunY - 14}" r="62" fill="${p.sky[1]}" opacity=".9"/>` : ''}
  ${layers.map((d, i) => `<path d="${d}" fill="${p.layers[i]}"/>${i < 3 ? `<path d="${d}" fill="url(#haze)"/>` : ''}`).join('\n  ')}
  <g fill="none" stroke-linecap="round">
    <path d="${trunk}" stroke="${p.vineEdge}" stroke-width="36"/>
    <path d="${upper}" stroke="${p.vineEdge}" stroke-width="30"/>
    <path d="${lower}" stroke="${p.vineEdge}" stroke-width="28"/>
    <path d="${twig}" stroke="${p.vineEdge}" stroke-width="21"/>
    <path d="${trunk}" stroke="${p.vine}" stroke-width="26"/>
    <path d="${upper}" stroke="${p.vine}" stroke-width="20"/>
    <path d="${lower}" stroke="${p.vine}" stroke-width="18"/>
    <path d="${twig}" stroke="${p.vine}" stroke-width="12"/>
    <path d="${trunk}" stroke="${p.vineHi}" stroke-width="5" opacity=".55" transform="translate(0 -7)"/>
    <path d="${upper}" stroke="${p.vineHi}" stroke-width="4" opacity=".5" transform="translate(0 -6)"/>
  </g>
  ${leaves.map(leaf).join('')}
  ${nodes.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="58" fill="url(#node)"/><circle cx="${x}" cy="${y}" r="17" fill="${p.node}" stroke="${mode === 'dark' ? '#2a1a0c' : '#fff3dc'}" stroke-width="5"/>`).join('')}
  <rect width="${W}" height="${H}" filter="url(#grain)"/>
</svg>`;
}

for (const mode of ['light', 'dark'] as const) {
  const file = `${out}wallpaper-${mode}.webp`;
  const info = await sharp(Buffer.from(svg(mode))).webp({ quality: 80, effort: 6 }).toFile(file);
  console.log(file, info.size, 'bytes');
}
