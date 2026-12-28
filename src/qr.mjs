/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M / L)
 * Supports Versions 1..14 (up to 362 UTF-8 bytes at ECC M, 458 UTF-8 bytes at ECC L).
 */

const ECC_INDICATOR = Object.freeze({
  L: 0b01,
  M: 0b00,
});

// [version]: alignment pattern center coordinates (ISO/IEC 18004 Annex E)
const ALIGNMENT_CENTERS = [
  [], // placeholder 0
  [], // V1
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
];

// RS block tables per ISO/IEC 18004 Table 9:
// [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const RS_TABLE = Object.freeze({
  M: [
    null,
    [10, 1, 16, 0, 0], // V1  total=26  data=16
    [16, 1, 28, 0, 0], // V2  total=44  data=28
    [26, 1, 44, 0, 0], // V3  total=70  data=44
    [18, 2, 32, 0, 0], // V4  total=100 data=64
    [24, 2, 43, 0, 0], // V5  total=134 data=86
    [16, 4, 27, 0, 0], // V6  total=172 data=108
    [18, 4, 31, 0, 0], // V7  total=196 data=124
    [22, 2, 38, 2, 39], // V8  total=242 data=154
    [22, 3, 36, 2, 37], // V9  total=292 data=182
    [26, 4, 43, 1, 44], // V10 total=346 data=216
    [30, 1, 50, 4, 51], // V11 total=404 data=254
    [22, 6, 36, 2, 37], // V12 total=466 data=290
    [22, 8, 37, 1, 38], // V13 total=532 data=334
    [24, 4, 40, 5, 41], // V14 total=581 data=365
  ],
  L: [
    null,
    [7, 1, 19, 0, 0], // V1  total=26  data=19
    [10, 1, 34, 0, 0], // V2  total=44  data=34
    [15, 1, 55, 0, 0], // V3  total=70  data=55
    [20, 1, 80, 0, 0], // V4  total=100 data=80
    [26, 1, 108, 0, 0], // V5  total=134 data=108
    [18, 2, 68, 0, 0], // V6  total=172 data=136
    [20, 2, 78, 0, 0], // V7  total=196 data=156
    [24, 2, 97, 0, 0], // V8  total=242 data=194
    [30, 2, 116, 0, 0], // V9  total=292 data=232
    [18, 2, 68, 2, 69], // V10 total=346 data=274
    [20, 4, 81, 0, 0], // V11 total=404 data=324
    [24, 2, 92, 2, 93], // V12 total=466 data=370
    [26, 4, 107, 0, 0], // V13 total=532 data=428
    [30, 3, 115, 1, 116], // V14 total=581 data=461
  ],
});

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly; // length = degree + 1, leading coeff poly[0] === 1
}

function rsComputeRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function selectVersion(byteLen, ecc = 'M') {
  const table = RS_TABLE[ecc];
  if (!table) throw new Error(`Unsupported QR ECC level: ${ecc}`);
  for (let v = 1; v < table.length; v++) {
    const [, g1b, g1d, g2b, g2d] = table[v];
    const dataCodewords = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= dataCodewords * 8) {
      return { version: v, dataCodewords, rsSpec: table[v] };
    }
  }
  throw new Error(`Input too long for QR encoder (${byteLen} UTF-8 bytes)`);
}

function buildDataCodewords(bytes, version, dataCodewords) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode indicator: Byte mode = 0100
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for V1..9, 16 bits for V10..26
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // Payload bytes
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }

  const capacityBits = dataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(dataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    out[byteIdx++] = b;
  }

  // Alternating pad bytes 0xEC, 0x11
  let padToggle = 0;
  while (byteIdx < dataCodewords) {
    out[byteIdx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return out;
}

function interleaveCodewords(data, rsSpec) {
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = rsSpec;
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i++) {
    const blk = data.subarray(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = data.subarray(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, ecPerBlock));
  }

  const maxDataLen = Math.max(g1Data, g2Data);
  const totalLen = data.length + (g1Blocks + g2Blocks) * ecPerBlock;
  const interleaved = new Uint8Array(totalLen);
  let pos = 0;

  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (i < dataBlocks[b].length) {
        interleaved[pos++] = dataBlocks[b][i];
      }
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      interleaved[pos++] = ecBlocks[b][i];
    }
  }
  return interleaved;
}

function makeGrid(size, fill = false) {
  return Array.from({ length: size }, () => Array(size).fill(fill));
}

function drawFinderPattern(modules, isFunction, centerR, centerC, size) {
  for (let dr = -4; dr <= 4; dr++) {
    for (let dc = -4; dc <= 4; dc++) {
      const r = centerR + dr;
      const c = centerC + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      modules[r][c] = dist !== 2 && dist !== 4;
      isFunction[r][c] = true;
    }
  }
}

function drawAlignmentPattern(modules, isFunction, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      modules[centerR + dr][centerC + dc] = dist !== 1;
      isFunction[centerR + dr][centerC + dc] = true;
    }
  }
}

function drawFunctionPatterns(modules, isFunction, version, size) {
  // Timing patterns
  for (let i = 0; i < size; i++) {
    modules[6][i] = i % 2 === 0;
    isFunction[6][i] = true;
    modules[i][6] = i % 2 === 0;
    isFunction[i][6] = true;
  }

  // Finder patterns + separators
  drawFinderPattern(modules, isFunction, 3, 3, size);
  drawFinderPattern(modules, isFunction, 3, size - 4, size);
  drawFinderPattern(modules, isFunction, size - 4, 3, size);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] || [];
  const n = centers.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      drawAlignmentPattern(modules, isFunction, centers[i], centers[j]);
    }
  }

  // Reserve format info modules + fixed dark module
  drawFormatBits(modules, isFunction, size, 'M', 0);

  // Version info (required for V >= 7)
  if (version >= 7) {
    drawVersionBits(modules, isFunction, version, size);
  }
}

function drawFormatBits(modules, isFunction, size, ecc, mask) {
  const data = (ECC_INDICATOR[ecc] << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  const set = (r, c, val) => {
    modules[r][c] = Boolean(val);
    isFunction[r][c] = true;
  };

  // Copy 1 (around top-left finder)
  for (let i = 0; i <= 5; i++) set(i, 8, (bits >>> i) & 1);
  set(7, 8, (bits >>> 6) & 1);
  set(8, 8, (bits >>> 7) & 1);
  set(8, 7, (bits >>> 8) & 1);
  for (let i = 9; i <= 14; i++) set(8, 14 - i, (bits >>> i) & 1);

  // Copy 2 (top-right & bottom-left)
  for (let i = 0; i <= 7; i++) set(8, size - 1 - i, (bits >>> i) & 1);
  for (let i = 8; i <= 14; i++) set(size - 15 + i, 8, (bits >>> i) & 1);

  // Fixed dark module
  set(size - 8, 8, 1);
}

function drawVersionBits(modules, isFunction, version, size) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  const bits = (version << 12) | rem;

  for (let i = 0; i < 18; i++) {
    const bit = Boolean((bits >>> i) & 1);
    const a = Math.floor(i / 3);
    const b = size - 11 + (i % 3);
    modules[b][a] = bit;
    isFunction[b][a] = true;
    modules[a][b] = bit;
    isFunction[a][b] = true;
  }
}

function drawCodewords(modules, isFunction, codewords, size) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunction[r][c]) {
          let dark = false;
          if (bitIdx < totalBits) {
            dark = Boolean((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1);
            bitIdx++;
          }
          modules[r][c] = dark;
        }
      }
    }
    upward = !upward;
  }
}

function shouldMask(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(modules, isFunction, mask, size) {
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && shouldMask(mask, r, c)) {
        modules[r][c] = !modules[r][c];
      }
    }
  }
}

function scoreLineRuns(line) {
  let penalty = 0;
  let runColor = line[0];
  let runLen = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === runColor) {
      runLen++;
    } else {
      if (runLen >= 5) penalty += 3 + (runLen - 5);
      runColor = line[i];
      runLen = 1;
    }
  }
  if (runLen >= 5) penalty += 3 + (runLen - 5);

  // Rule N3: 1:1:3:1:1 finder-like ratio preceded or followed by 4 light modules
  const n = line.length;
  for (let i = 0; i <= n - 11; i++) {
    const pat1 =
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10];
    const pat2 =
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10];
    if (pat1 || pat2) penalty += 40;
  }
  return penalty;
}

function computePenalty(modules, size) {
  let penalty = 0;
  const colBuf = new Array(size);

  // Rule N1 + N3 on rows and columns
  for (let r = 0; r < size; r++) {
    penalty += scoreLineRuns(modules[r]);
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
    penalty += scoreLineRuns(colBuf);
  }

  // Rule N2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c];
      if (color === modules[r][c + 1] && color === modules[r + 1][c] && color === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule N4: balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

/**
 * Encode arbitrary UTF-8 string into an ISO/IEC 18004 QR matrix.
 * @param {string} text
 * @param {{ ecc?: 'M' | 'L' }} [opts]
 * @returns {{ version: number, size: number, ecc: string, mask: number, modules: boolean[][] }}
 */
export function encodeQrMatrix(text, { ecc = 'M' } = {}) {
  const level = ecc === 'L' ? 'L' : 'M';
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  const { version, dataCodewords, rsSpec } = selectVersion(bytes.length, level);
  const size = 17 + version * 4;

  const data = buildDataCodewords(bytes, version, dataCodewords);
  const codewords = interleaveCodewords(data, rsSpec);

  const modules = makeGrid(size, false);
  const isFunction = makeGrid(size, false);

  drawFunctionPatterns(modules, isFunction, version, size);
  drawCodewords(modules, isFunction, codewords, size);

  let bestMask = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(modules, isFunction, mask, size);
    drawFormatBits(modules, isFunction, size, level, mask);
    const p = computePenalty(modules, size);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = mask;
    }
    applyMask(modules, isFunction, mask, size); // revert XOR
  }

  applyMask(modules, isFunction, bestMask, size);
  drawFormatBits(modules, isFunction, size, level, bestMask);

  return { version, size, ecc: level, mask: bestMask, modules };
}

function escapeAttr(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Render an ISO/IEC 18004 QR code as a self-contained SVG string.
 * @param {string} text
 * @param {{ size?: number, margin?: number, dark?: string, light?: string, ecc?: 'M' | 'L' }} [opts]
 * @returns {string}
 */
export function renderQrSvg(
  text,
  { size = 220, margin = 4, dark = '#111827', light = '#ffffff', ecc = 'M' } = {}
) {
  const qr = encodeQrMatrix(text, { ecc });
  const quiet = Math.max(0, Math.trunc(Number(margin) || 0));
  const pxSize = Math.max(64, Math.trunc(Number(size) || 220));
  const viewSize = qr.size + quiet * 2;

  const pathParts = [];
  for (let r = 0; r < qr.size; r++) {
    const row = qr.modules[r];
    let c = 0;
    while (c < qr.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < qr.size && row[c]) c++;
      const runLen = c - start;
      pathParts.push(`M${start + quiet} ${r + quiet}h${runLen}v1h-${runLen}z`);
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" ` +
    `width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="100%" height="100%" fill="${escapeAttr(light)}"/>` +
    `<path fill="${escapeAttr(dark)}" d="${pathParts.join('')}"/>` +
    `</svg>`
  );
}
