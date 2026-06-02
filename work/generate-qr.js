const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const text = 'http://192.168.1.140:3000';
const outFile = path.join(__dirname, '..', 'outputs', 'assets', 'qr-dubnote.svg');
const outPng = path.join(__dirname, '..', 'outputs', 'assets', 'qr-dubnote.png');

const VERSION = 2;
const SIZE = 21 + (VERSION - 1) * 4;
const DATA_CODEWORDS = 34;
const ECC_CODEWORDS = 10;

const matrix = Array.from({ length: SIZE }, () => Array(SIZE).fill(null));
const reserved = Array.from({ length: SIZE }, () => Array(SIZE).fill(false));

function setModule(row, col, value, isReserved = true) {
  if (row < 0 || col < 0 || row >= SIZE || col >= SIZE) return;
  matrix[row][col] = Boolean(value);
  if (isReserved) reserved[row][col] = true;
}

function drawFinder(row, col) {
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r;
      const cc = col + c;
      const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const dark = inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      setModule(rr, cc, dark);
    }
  }
}

function drawAlignment(centerRow, centerCol) {
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      const edge = Math.max(Math.abs(r), Math.abs(c)) !== 1;
      setModule(centerRow + r, centerCol + c, edge);
    }
  }
}

function drawFunctionPatterns() {
  drawFinder(0, 0);
  drawFinder(0, SIZE - 7);
  drawFinder(SIZE - 7, 0);
  for (let i = 0; i < SIZE; i++) {
    if (!reserved[6][i]) setModule(6, i, i % 2 === 0);
    if (!reserved[i][6]) setModule(i, 6, i % 2 === 0);
  }
  drawAlignment(18, 18);
  setModule(4 * VERSION + 9, 8, true);
  reserveFormatAreas();
}

function reserveFormatAreas() {
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setModule(8, i, false);
      setModule(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setModule(8, SIZE - 1 - i, false);
    setModule(SIZE - 1 - i, 8, false);
  }
}

function bitsToCodewords() {
  const bytes = Array.from(Buffer.from(text, 'utf8'));
  const bits = [];
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, 8);
  for (const byte of bytes) appendBits(bits, byte, 8);
  const maxBits = DATA_CODEWORDS * 8;
  appendBits(bits, 0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  }
  for (let pad = 0xec; data.length < DATA_CODEWORDS; pad = pad === 0xec ? 0x11 : 0xec) {
    data.push(pad);
  }
  return data;
}

function appendBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

function reedSolomon(data, degree) {
  const gen = rsGenerator(degree);
  const result = Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    for (let i = 0; i < degree; i++) result[i] ^= gfMul(gen[i], factor);
  }
  return result;
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], 1);
      next[j + 1] ^= gfMul(poly[j], gfPow(2, i));
    }
    poly = next;
  }
  return poly.slice(1);
}

function gfMul(a, b) {
  let result = 0;
  while (b) {
    if (b & 1) result ^= a;
    a <<= 1;
    if (a & 0x100) a ^= 0x11d;
    b >>>= 1;
  }
  return result;
}

function gfPow(x, power) {
  let result = 1;
  for (let i = 0; i < power; i++) result = gfMul(result, x);
  return result;
}

function placeData(codewords) {
  const bits = [];
  for (const cw of codewords) appendBits(bits, cw, 8);
  let bitIndex = 0;
  let upward = true;
  for (let col = SIZE - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < SIZE; i++) {
      const row = upward ? SIZE - 1 - i : i;
      for (let c = 0; c < 2; c++) {
        const cc = col - c;
        if (!reserved[row][cc]) {
          matrix[row][cc] = bitIndex < bits.length ? Boolean(bits[bitIndex++]) : false;
        }
      }
    }
    upward = !upward;
  }
}

function maskBit(mask, row, col) {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2 + (row * col) % 3) === 0;
    case 6: return (((row * col) % 2 + (row * col) % 3) % 2) === 0;
    default: return (((row + col) % 2 + (row * col) % 3) % 2) === 0;
  }
}

function applyMask(mask) {
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (!reserved[r][c] && maskBit(mask, r, c)) matrix[r][c] = !matrix[r][c];
    }
  }
}

function formatBits(mask) {
  const data = (1 << 3) | mask; // ECC level L.
  let bits = data << 10;
  const generator = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((bits >>> i) & 1) bits ^= generator << (i - 10);
  }
  return ((data << 10) | bits) ^ 0x5412;
}

function drawFormatBits(mask) {
  const bits = formatBits(mask);
  const get = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) setModule(8, i, get(i));
  setModule(8, 7, get(6));
  setModule(8, 8, get(7));
  setModule(7, 8, get(8));
  for (let i = 9; i < 15; i++) setModule(14 - i, 8, get(i));
  for (let i = 0; i < 8; i++) setModule(SIZE - 1 - i, 8, get(i));
  for (let i = 8; i < 15; i++) setModule(8, SIZE - 15 + i, get(i));
}

function toSvg() {
  const scale = 10;
  const margin = 4;
  const view = SIZE + margin * 2;
  const rects = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (matrix[r][c]) rects.push(`<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${view * scale}" height="${view * scale}" viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><g fill="#061b3d">${rects.join('')}</g></svg>\n`;
}

drawFunctionPatterns();
const data = bitsToCodewords();
const ecc = reedSolomon(data, ECC_CODEWORDS);
placeData([...data, ...ecc]);
const mask = 0;
applyMask(mask);
drawFormatBits(mask);
fs.writeFileSync(outFile, toSvg());
fs.writeFileSync(outPng, toPng());
console.log(outFile);

function toPng() {
  const scale = 12;
  const margin = 4;
  const size = SIZE + margin * 2;
  const width = size * scale;
  const height = size * scale;
  const rgba = Buffer.alloc(width * height * 4, 0xff);

  const black = [0x06, 0x1b, 0x3d, 0xff];
  const white = [0xff, 0xff, 0xff, 0xff];

  const paint = (x, y, color) => {
    const idx = (y * width + x) * 4;
    rgba[idx] = color[0];
    rgba[idx + 1] = color[1];
    rgba[idx + 2] = color[2];
    rgba[idx + 3] = color[3];
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) paint(x, y, white);
  }

  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (!matrix[r][c]) continue;
      for (let yy = 0; yy < scale; yy++) {
        for (let xx = 0; xx < scale; xx++) {
          paint((c + margin) * scale + xx, (r + margin) * scale + yy, black);
        }
      }
    }
  }

  const scanlines = [];
  for (let y = 0; y < height; y++) {
    const line = Buffer.alloc(width * 4 + 1);
    line[0] = 0;
    rgba.copy(line, 1, y * width * 4, (y + 1) * width * 4);
    scanlines.push(line);
  }
  const compressed = zlib.deflateSync(Buffer.concat(scanlines));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr(width, height)),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0))
  ]);
  return png;
}

function ihdr(width, height) {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(width, 0);
  b.writeUInt32BE(height, 4);
  b[8] = 8;
  b[9] = 6;
  b[10] = 0;
  b[11] = 0;
  b[12] = 0;
  return b;
}

function chunk(type, data) {
  const t = Buffer.from(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & (-(c & 1)));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}
