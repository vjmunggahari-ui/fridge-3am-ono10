// The cake swears it was never touched — fridge at 3 a.m.
// Node 22, no dependencies. Own raster canvas (2x supersampled) + PNG encoder.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";

const W = 1024, H = 1024, S = 2;               // output size, supersample factor
const BW = W * S, BH = H * S;
const buf = new Uint8Array(BW * BH * 4);        // RGBA

type C = [number, number, number, number];      // r,g,b,a 0..255
const rgb = (hex: string, a = 255): C => [
  parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16), a,
];
const INK = rgb("#10182e"), WHITE = rgb("#ffffff");

function blend(x: number, y: number, c: C) {
  if (x < 0 || y < 0 || x >= BW || y >= BH) return;
  const i = (y * BW + x) * 4, a = c[3] / 255;
  buf[i] = c[0] * a + buf[i] * (1 - a);
  buf[i + 1] = c[1] * a + buf[i + 1] * (1 - a);
  buf[i + 2] = c[2] * a + buf[i + 2] * (1 - a);
  buf[i + 3] = 255;
}
// scan a bbox in output coords, fill where test(x,y) holds (centre-sampled at SS res)
function scan(x0: number, y0: number, x1: number, y1: number, c: C,
              test: (x: number, y: number) => boolean) {
  const ix0 = Math.max(0, Math.floor(x0 * S)), ix1 = Math.min(BW - 1, Math.ceil(x1 * S));
  const iy0 = Math.max(0, Math.floor(y0 * S)), iy1 = Math.min(BH - 1, Math.ceil(y1 * S));
  for (let iy = iy0; iy <= iy1; iy++)
    for (let ix = ix0; ix <= ix1; ix++)
      if (test((ix + 0.5) / S, (iy + 0.5) / S)) blend(ix, iy, c);
}
const rect = (x: number, y: number, w: number, h: number, c: C) =>
  scan(x, y, x + w, y + h, c, (px, py) => px >= x && px < x + w && py >= y && py < y + h);
function rrect(x: number, y: number, w: number, h: number, r: number, c: C) {
  scan(x, y, x + w, y + h, c, (px, py) => {
    const dx = Math.max(x + r - px, px - (x + w - r), 0);
    const dy = Math.max(y + r - py, py - (y + h - r), 0);
    return dx * dx + dy * dy <= r * r && px >= x && px <= x + w && py >= y && py <= y + h;
  });
}
const circle = (cx: number, cy: number, r: number, c: C) =>
  scan(cx - r, cy - r, cx + r, cy + r, c, (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r);
const ellipse = (cx: number, cy: number, rx: number, ry: number, c: C) =>
  scan(cx - rx, cy - ry, cx + rx, cy + ry, c,
    (x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1);
function poly(pts: [number, number][], c: C) {
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  scan(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), c, (x, y) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  });
}
function line(x0: number, y0: number, x1: number, y1: number, w: number, c: C) {
  const r = w / 2, dx = x1 - x0, dy = y1 - y0, len2 = dx * dx + dy * dy || 1;
  scan(Math.min(x0, x1) - r, Math.min(y0, y1) - r, Math.max(x0, x1) + r, Math.max(y0, y1) + r, c,
    (x, y) => {
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2));
      return (x - (x0 + t * dx)) ** 2 + (y - (y0 + t * dy)) ** 2 <= r * r;
    });
}
// outlined variants: ink underlay grown by `o`, then the fill
const oCircle = (cx: number, cy: number, r: number, c: C, o = 7) => { circle(cx, cy, r + o, INK); circle(cx, cy, r, c); };
const oEllipse = (cx: number, cy: number, rx: number, ry: number, c: C, o = 7) => { ellipse(cx, cy, rx + o, ry + o, INK); ellipse(cx, cy, rx, ry, c); };
const oRrect = (x: number, y: number, w: number, h: number, r: number, c: C, o = 7) => {
  rrect(x - o, y - o, w + 2 * o, h + 2 * o, r + o, INK); rrect(x, y, w, h, r, c);
};
function oPoly(pts: [number, number][], c: C, o = 7) {
  // grow around centroid — good enough for our chunky convex-ish shapes
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  poly(pts.map(([x, y]): [number, number] => {
    const d = Math.hypot(x - cx, y - cy) || 1;
    return [x + ((x - cx) / d) * o, y + ((y - cy) / d) * o];
  }), INK);
  poly(pts, c);
}
const capsule = (x0: number, y0: number, x1: number, y1: number, w: number, c: C, o = 7) => {
  line(x0, y0, x1, y1, w + 2 * o, INK); line(x0, y0, x1, y1, w, c);
};
// rotated rectangle as polygon
function rotRect(cx: number, cy: number, w: number, h: number, deg: number): [number, number][] {
  const a = (deg * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
  return ([[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]] as [number, number][])
    .map(([x, y]): [number, number] => [cx + x * ca - y * sa, cy + x * sa + y * ca]);
}
// eye: white, pupil pushed toward (dx,dy)
function eye(cx: number, cy: number, r: number, dx: number, dy: number, pr = 0.42) {
  oCircle(cx, cy, r, WHITE, 5);
  circle(cx + dx * r * 0.45, cy + dy * r * 0.45, r * pr, INK);
  circle(cx + dx * r * 0.45 + r * 0.14, cy + dy * r * 0.45 - r * 0.14, r * 0.13, WHITE);
}

// ---------- scene ----------
const NAVY = rgb("#0a1730"), CAVITY = rgb("#173a6e"), CAVITY2 = rgb("#1d4784");
const SHELF = rgb("#cfe9f7"), SHELF_EDGE = rgb("#8fc3e2");

// background: night gradient
for (let y = 0; y < H; y++) {
  const t = y / H;
  rect(0, y, W, 1, [10 + 6 * t, 23 + 10 * t, 48 + 22 * t, 255]);
}
// fridge body / door frame
oRrect(52, 30, 920, 964, 46, rgb("#dceef8"), 10);
rrect(84, 62, 856, 900, 34, CAVITY);
// cavity shading: lighter toward the bulb, darker at the floor
for (let y = 62; y < 962; y += 4) {
  const t = (y - 62) / 900;
  const c: C = [CAVITY2[0] + (13 - CAVITY2[0]) * t, CAVITY2[1] + (32 - CAVITY2[1]) * t,
                CAVITY2[2] + (66 - CAVITY2[2]) * t, 255];
  scan(84, y, 940, y + 4, c, (x, py) => py >= y && py < y + 4 &&
    ((x - 512) / 428) ** 2 + ((py - 512) / 450) ** 2 <= 1.18);
}
rrect(84, 62, 856, 900, 34, rgb("#000000", 0)); // no-op keep shape order clear

// warm light cone from the top bulb
poly([[512, 118], [196, 760], [828, 760]], rgb("#ffd76a", 52));
poly([[512, 118], [300, 700], [724, 700]], rgb("#ffe89a", 46));
ellipse(512, 700, 330, 90, rgb("#ffd76a", 34));

// shelves (three) + soft shadows land on them later
const shelfYs = [372, 676, 934];
for (const y of shelfYs) {
  rrect(104, y, 816, 20, 9, SHELF_EDGE);
  rrect(104, y - 6, 816, 16, 8, SHELF);
  line(104, y + 14, 920, y + 14, 5, INK);
}
const shadow = (cx: number, cy: number, rx: number) => ellipse(cx, cy, rx, 15, rgb("#06122a", 90));

// ---------- clock: 3:00, top-left ----------
oCircle(196, 168, 58, WHITE, 8);
for (let i = 0; i < 12; i++) {
  const a = (i / 12) * Math.PI * 2;
  circle(196 + Math.sin(a) * 44, 168 - Math.cos(a) * 44, i % 3 === 0 ? 5 : 3, INK);
}
line(196, 168, 196, 128, 9, INK);          // minute hand -> 12
line(196, 168, 232, 168, 11, INK);         // hour hand -> 3
circle(196, 168, 8, rgb("#e23b4e"));

// ---------- bulb ----------
line(512, 62, 512, 92, 10, INK);
oCircle(512, 122, 34, rgb("#ffe89a"), 7);
circle(512, 122, 20, rgb("#fff6cf"));
for (const [x, y] of [[440, 96], [584, 96], [428, 150], [596, 150]] as const)
  line(512 + (x - 512) * 0.62, 122 + (y - 122) * 0.62, x, y, 7, rgb("#ffd76a"));

// ---------- top-right: sleepy bottles (fridge dressing) ----------
function bottle(x: number, baseY: number, w: number, h: number, c: C) {
  oRrect(x, baseY - h, w, h, 14, c, 6);
  oRrect(x + w / 2 - 13, baseY - h - 34, 26, 40, 6, c, 6);
  rrect(x + w / 2 - 16, baseY - h - 52, 32, 20, 5, rgb("#e23b4e"));
  rrect(x + 10, baseY - h + 26, w - 20, 12, 6, rgb("#ffffff", 70));
}
shadow(800, 370, 110);
bottle(716, 368, 62, 150, rgb("#2e8f86"));
bottle(792, 368, 54, 118, rgb("#7a4fa3"));
bottle(852, 368, 48, 168, rgb("#c95d2e"));
// closed sleepy eyes on the tall bottle
line(860, 262, 874, 262, 6, INK); line(882, 262, 896, 262, 6, INK);

// ---------- LEFT top shelf: milk carton guard ----------
shadow(232, 370, 105);
// toothpick spear (behind shield arm, in front of body edge)
line(330, 372, 386, 150, 9, rgb("#d9a05b"));
oPoly([[386, 108], [404, 156], [372, 162]], rgb("#cfd8e3"), 5);   // spear tip
circle(378, 196, 15, rgb("#7fae3f"));                              // olive on the spear
circle(378, 196, 6, rgb("#e23b4e"));
// carton body + gable
oPoly([[168, 368], [168, 238], [232, 186], [296, 238], [296, 368]], WHITE, 8);
poly([[168, 238], [232, 186], [296, 238]], rgb("#7ec3ee"));        // gable
line(168, 238, 296, 238, 8, INK);
line(232, 186, 232, 238, 7, INK);
rrect(168, 318, 128, 50, 4, rgb("#3f8fd2"));                        // blue band
circle(232, 343, 15, WHITE); circle(232, 343, 8, rgb("#3f8fd2"));  // badge dot, no words
// stern face
eye(206, 276, 17, 0.7, 0.1); eye(258, 276, 17, 0.7, 0.1);
line(186, 248, 222, 262, 10, INK); line(278, 248, 242, 262, 10, INK); // angry brows
line(216, 306, 248, 306, 8, INK);                                   // flat mouth
// arm to spear + bottle-cap shield
capsule(292, 300, 344, 282, 17, WHITE, 6);
oCircle(150, 312, 46, rgb("#cfd8e3"), 7);
for (let i = 0; i < 12; i++) {
  const a = (i / 12) * Math.PI * 2;
  circle(150 + Math.cos(a) * 44, 312 + Math.sin(a) * 44, 8, rgb("#aebccb"));
}
oCircle(150, 312, 30, rgb("#e23b4e"), 5);
circle(150, 312, 11, WHITE);

// ---------- CENTER: the guilty cake ----------
shadow(512, 674, 235);
// fork hidden behind its back, peeking out on the right (drawn before cake)
line(688, 640, 716, 500, 15, rgb("#cfd8e3"));
line(688, 640, 716, 500, 15, INK); line(692, 634, 718, 506, 8, rgb("#cfd8e3"));
for (let i = -1; i <= 1; i++) line(716 + i * 17, 502, 722 + i * 19, 442, 10, rgb("#cfd8e3"));
line(698, 500, 740, 500, 12, rgb("#cfd8e3"));
// plate
oEllipse(512, 656, 238, 42, rgb("#eef6fb"), 8);
ellipse(512, 650, 196, 30, rgb("#cfe3f2"));
// cake body: big pink round
const CX = 512, CY = 500, CR = 168;
oCircle(CX, CY, CR, rgb("#f78fb8"), 9);
// frosting cap with drips
scan(CX - CR, CY - CR, CX + CR, CY - 40, rgb("#ffd3e4"), (x, y) => {
  const inCake = (x - CX) ** 2 + (y - CY) ** 2 <= CR * CR;
  const drip = CY - 96 + 26 * Math.abs(Math.sin((x - CX) / 34));
  return inCake && y < drip;
});
for (const dx of [-120, -64, 0, 64, 118]) circle(CX + dx, CY - 96 + 20 * Math.abs(Math.sin(dx / 34)), 17, rgb("#ffd3e4"));
// sprinkles
const sprinkleCols = ["#e23b4e", "#ffd76a", "#3f8fd2", "#57b25e", "#7a4fa3"];
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
for (let i = 0; i < 26; i++) {
  const a = rnd() * Math.PI * 2, rr = 30 + rnd() * 118;
  const x = CX + Math.cos(a) * rr, y = CY - 118 + rnd() * 66;
  if ((x - CX) ** 2 + (y - CY) ** 2 < (CR - 16) ** 2)
    line(x, y, x + 13, y + 5, 7, rgb(sprinkleCols[i % sprinkleCols.length]));
}
// missing slice: wedge cut out of the upper-right, dark cavity + cream cut faces
const a0 = -0.32, a1 = 0.62;                       // sector angles (rad, 0 = east)
const wedge: [number, number][] = [[CX + 18, CY + 6]];
for (let i = 0; i <= 14; i++) {
  const a = a0 + ((a1 - a0) * i) / 14;
  wedge.push([CX + Math.cos(a) * (CR + 4), CY + Math.sin(a) * (CR + 4)]);
}
poly(wedge, rgb("#274a7d"));                        // the empty space where cake was
const pA: [number, number] = [CX + Math.cos(a0) * CR, CY + Math.sin(a0) * CR];
const pB: [number, number] = [CX + Math.cos(a1) * CR, CY + Math.sin(a1) * CR];
line(CX + 18, CY + 6, pA[0], pA[1], 15, rgb("#fff1d6"));   // cut face 1 (cream)
line(CX + 18, CY + 6, pB[0], pB[1], 15, rgb("#ffe3ec"));   // cut face 2
line(CX + 18, CY + 6, pA[0], pA[1], 5, rgb("#f2b8c6"));
line(CX + 18, CY + 6, pB[0], pB[1], 5, rgb("#f2b8c6"));
// cherry, top-left, with stem
line(CX - 92, CY - 140, CX - 66, CY - 178, 8, rgb("#57b25e"));
oCircle(CX - 98, CY - 128, 30, rgb("#e23b4e"), 7);
circle(CX - 108, CY - 140, 9, rgb("#ffffff", 200));
// guilty face: wide eyes glancing right, tiny o mouth, blush
eye(CX - 58, CY + 26, 34, 1, -0.15, 0.34);
eye(CX + 34, CY + 26, 34, 1, -0.15, 0.34);
line(CX - 92, CY - 26, CX - 30, CY - 38, 10, INK);   // raised worried brows
line(CX + 4, CY - 38, CX + 62, CY - 26, 10, INK);
oCircle(CX - 12, CY + 96, 15, rgb("#8c2b3f"), 6);    // "o" mouth
ellipse(CX - 112, CY + 82, 26, 15, rgb("#ff6f9c", 170));
ellipse(CX + 88, CY + 82, 26, 15, rgb("#ff6f9c", 170));
// little arms: left waving innocence, right tucked behind back toward the fork
capsule(CX - 150, CY + 74, CX - 208, CY + 6, 24, rgb("#f78fb8"), 7);
circle(CX - 212, CY - 2, 17, rgb("#ffd3e4"));
capsule(CX + 142, CY + 88, CX + 196, CY + 128, 24, rgb("#f78fb8"), 7);
// crumbs trailing from the missing slice to the plate edge
for (const [x, y, r] of [[668, 612, 13], [706, 634, 10], [640, 640, 9], [742, 652, 8],
                         [612, 618, 8], [700, 600, 7]] as const)
  oCircle(x, y, r, rgb("#f2b8c6"), 4);

// ---------- LEFT bottom: cheese wedge tiptoeing away ----------
shadow(238, 932, 130);
// legs first (tiptoe: one heel up)
line(196, 884, 182, 922, 15, INK); line(182, 922, 208, 926, 13, INK);
line(282, 884, 306, 912, 15, INK); line(306, 912, 330, 906, 13, INK);
// wedge body
oPoly([[128, 892], [352, 892], [352, 742]], rgb("#ffc93c"), 9);
poly([[128, 892], [352, 892], [352, 742]], rgb("#ffc93c"));
line(128, 892, 352, 742, 0, INK);
for (const [x, y, r] of [[316, 856, 21], [272, 884, 14], [330, 792, 13], [238, 886, 10]] as const)
  oCircle(x, y, r, rgb("#e8a81c"), 4);
// sunglasses
oRrect(238, 796, 52, 40, 13, INK, 4);
oRrect(300, 796, 52, 40, 13, INK, 4);
line(290, 808, 300, 808, 9, INK);
line(248, 806, 268, 826, 7, rgb("#ffffff", 190));
line(310, 806, 330, 826, 7, rgb("#ffffff", 190));
line(352, 806, 372, 792, 8, INK);                    // temple arm
// sneaky grin + arm
scan(282, 846, 336, 882, INK, (x, y) =>
  Math.abs(Math.hypot(x - 309, y - 848) - 26) < 4.5 && y > 850);
capsule(344, 856, 388, 824, 18, rgb("#ffc93c"), 6);

// ---------- RIGHT bottom: pickle poker ----------
shadow(786, 932, 150);
// table
line(786, 884, 786, 930, 16, INK);
line(742, 930, 830, 930, 14, INK);
oEllipse(786, 872, 118, 34, rgb("#2e7d4f"), 8);
ellipse(786, 866, 96, 24, rgb("#37965f"));
// pickles: three green capsules around the table
function pickle(cx: number, cy: number, tilt: number, sweat: boolean) {
  const dx = Math.sin(tilt) * 62, dy = Math.cos(tilt) * 62;
  capsule(cx - dx, cy + dy, cx + dx, cy - dy, 62, rgb("#57b25e"), 8);
  for (const t of [-0.5, 0, 0.5])
    circle(cx + dx * t + 12, cy - dy * t + 16, 6, rgb("#3d8a44"));
  const hx = cx + dx * 0.82, hy = cy - dy * 0.82;    // head end
  eye(hx - 13, hy, 12, 0.4, 0.5, 0.45);
  eye(hx + 14, hy, 12, 0.4, 0.5, 0.45);
  line(hx - 9, hy + 22, hx + 10, hy + 22, 6, INK);
  if (sweat) {                                        // sweat drop
    oPoly([[hx + 34, hy - 34], [hx + 22, hy - 8], [hx + 46, hy - 8]], rgb("#7ec3ee"), 4);
    circle(hx + 34, hy - 8, 12, rgb("#7ec3ee"));
  }
}
pickle(664, 836, 0.32, false);
pickle(912, 836, -0.32, true);
pickle(788, 768, 0.06, false);
// cards + red chips on the table
for (const [x, y, d] of [[724, 858, -18], [786, 850, 6], [846, 858, 20]] as const) {
  oPoly(rotRect(x, y, 40, 56, d), WHITE, 5);
  circle(x, y, 7, rgb("#e23b4e"));
}
for (const [x, y] of [[752, 884], [820, 884]] as const)
  for (let i = 0; i < 3; i++) oEllipse(x, y - i * 11, 21, 9, rgb("#e23b4e"), 4);
circle(786, 884, 10, rgb("#ffd76a"));                 // one gold chip in the pot

// cold puffs drifting
for (const [x, y, r] of [[150, 560, 26], [196, 584, 18], [884, 520, 24], [842, 548, 16]] as const)
  circle(x, y, r, rgb("#cfe9f7", 60));

// ---------- downsample 2x -> 1x ----------
const out = new Uint8Array(W * H * 4);
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      for (let dy = 0; dy < S; dy++)
        for (let dx = 0; dx < S; dx++)
          sum += buf[((y * S + dy) * BW + x * S + dx) * 4 + ch];
      out[o + ch] = Math.round(sum / (S * S));
    }
  }

// ---------- PNG encoder ----------
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6;                              // 8-bit RGBA
const raw = Buffer.alloc(H * (1 + W * 4));
for (let y = 0; y < H; y++) {
  raw[y * (1 + W * 4)] = 0;                            // filter: none
  raw.set(out.subarray(y * W * 4, (y + 1) * W * 4), y * (1 + W * 4) + 1);
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", new Uint8Array(0)),
]);
if (!existsSync("/output")) mkdirSync("/output", { recursive: true });
writeFileSync("/output/entry.png", png);
const { readFileSync } = await import("node:fs");
const written = readFileSync("/output/entry.png");
const signature = [137, 80, 78, 71, 13, 10, 26, 10];
if (written.length > 1024 * 1024)
  throw new Error(`entry.png is ${written.length} bytes, exceeding the 1 MiB limit`);
if (written.length < 24 || signature.some((b, i) => written[i] !== b))
  throw new Error("entry.png has an invalid PNG signature");
if (written.toString("ascii", 12, 16) !== "IHDR" ||
    written.readUInt32BE(16) !== 1024 || written.readUInt32BE(20) !== 1024)
  throw new Error("entry.png IHDR is not 1024x1024");
console.log(`wrote /output/entry.png ${written.length} bytes ${W}x${H}`);
