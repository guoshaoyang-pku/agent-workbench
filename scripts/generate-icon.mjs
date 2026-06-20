import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const buildDir = path.join(root, "build");
const iconsetDir = path.join(buildDir, "icon.iconset");
const iconPath = path.join(buildDir, "icon.icns");
const previewPngPath = path.join(buildDir, "icon.png");
const CRC_TABLE = makeCrcTable();

const icnsEntries = [
  ["icp4", 16],
  ["icp5", 32],
  ["icp6", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024]
];

rmSync(iconsetDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });
writeFileSync(previewPngPath, createPng(1024));
writeFileSync(iconPath, encodeIcns(icnsEntries.map(([type, size]) => [type, createPng(size)])));

function createPng(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = size / 1024;

  paintRoundedRect(pixels, size, 78, 78, 868, 868, 210, [16, 17, 20, 255], scale);
  paintRoundedRect(pixels, size, 174, 202, 676, 620, 92, [27, 30, 36, 255], scale);
  paintRoundedRect(pixels, size, 248, 298, 246, 116, 38, [238, 214, 111, 255], scale);
  paintRoundedRect(pixels, size, 248, 354, 528, 354, 54, [228, 199, 102, 255], scale);
  paintRoundedRect(pixels, size, 294, 412, 436, 248, 38, [244, 220, 124, 255], scale);
  paintRoundedRect(pixels, size, 330, 486, 364, 136, 24, [17, 19, 24, 255], scale);
  paintRect(pixels, size, 372, 528, 46, 18, [105, 198, 155, 255], scale);
  paintRect(pixels, size, 406, 558, 46, 18, [105, 198, 155, 255], scale);
  paintRect(pixels, size, 480, 558, 124, 18, [231, 233, 238, 235], scale);
  paintRect(pixels, size, 616, 558, 34, 18, [228, 199, 102, 255], scale);

  return encodePng(size, size, pixels);
}

function paintRect(pixels, size, x, y, width, height, color, scale) {
  const left = Math.round(x * scale);
  const top = Math.round(y * scale);
  const right = Math.round((x + width) * scale);
  const bottom = Math.round((y + height) * scale);
  for (let py = top; py < bottom; py += 1) {
    for (let px = left; px < right; px += 1) {
      blendPixel(pixels, size, px, py, color, color[3] / 255);
    }
  }
}

function paintRoundedRect(pixels, size, x, y, width, height, radius, color, scale) {
  const left = Math.floor(x * scale);
  const top = Math.floor(y * scale);
  const right = Math.ceil((x + width) * scale);
  const bottom = Math.ceil((y + height) * scale);
  const r = radius * scale;

  for (let py = top; py < bottom; py += 1) {
    for (let px = left; px < right; px += 1) {
      const localX = px + 0.5 - (x * scale + width * scale / 2);
      const localY = py + 0.5 - (y * scale + height * scale / 2);
      const qx = Math.abs(localX) - (width * scale / 2 - r);
      const qy = Math.abs(localY) - (height * scale / 2 - r);
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const inside = Math.min(Math.max(qx, qy), 0);
      const distance = outside + inside - r;
      const alpha = clamp(0.5 - distance, 0, 1) * (color[3] / 255);
      if (alpha > 0) {
        blendPixel(pixels, size, px, py, color, alpha);
      }
    }
  }
}

function blendPixel(pixels, size, x, y, color, alpha) {
  if (x < 0 || y < 0 || x >= size || y >= size || alpha <= 0) {
    return;
  }

  const offset = (y * size + x) * 4;
  const destinationAlpha = pixels[offset + 3] / 255;
  const nextAlpha = alpha + destinationAlpha * (1 - alpha);
  for (let channel = 0; channel < 3; channel += 1) {
    const source = color[channel] / 255;
    const destination = pixels[offset + channel] / 255;
    const next = nextAlpha === 0 ? 0 : (source * alpha + destination * destinationAlpha * (1 - alpha)) / nextAlpha;
    pixels[offset + channel] = Math.round(next * 255);
  }
  pixels[offset + 3] = Math.round(nextAlpha * 255);
}

function encodePng(width, height, pixels) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rawOffset = y * (width * 4 + 1);
    raw[rawOffset] = 0;
    pixels.copy(raw, rawOffset + 1, y * width * 4, (y + 1) * width * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function encodeIcns(entries) {
  const chunks = entries.map(([type, data]) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, "ascii");
    header.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([header, data]);
  });
  const totalLength = 8 + chunks.reduce((total, chunk) => total + chunk.length, 0);
  const header = Buffer.alloc(8);
  header.write("icns", 0, 4, "ascii");
  header.writeUInt32BE(totalLength, 4);
  return Buffer.concat([header, ...chunks], totalLength);
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeCrcTable() {
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
