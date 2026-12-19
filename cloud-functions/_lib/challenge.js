/**
 * InfinityFree / MyOwnFreeHost 浏览器校验（slowAES.testcookie）处理。
 *
 * 源站被主机商的 testcookie 防护拦截时，会返回一段包含：
 *   var a=toNumbers("<key>"), b=toNumbers("<iv>"), c=toNumbers("<cipher>");
 *   document.cookie="__test="+toHex(slowAES.decrypt(c,2,a,b))+"; ...";
 *   location.href="<target>";
 * 的 HTML 挑战页。这里实现与 slowAES.decrypt(c, 2, a, b) 等价的
 * AES-128-CBC 解密（不做去填充，输出完整 16 字节十六进制），用于计算 __test Cookie。
 */

/* ---------------- AES-128 基础表（运行时生成，避免手写大表出错） ---------------- */

function gfMul(a, b) {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p;
}

function rotl8(x, n) {
  return ((x << n) | (x >> (8 - n))) & 0xff;
}

function buildSbox() {
  const sbox = new Uint8Array(256);
  for (let x = 0; x < 256; x++) {
    let inv = 0;
    if (x !== 0) {
      // x^254 = x^-1 in GF(2^8)
      inv = 1;
      let base = x;
      let exp = 254;
      while (exp > 0) {
        if (exp & 1) inv = gfMul(inv, base);
        base = gfMul(base, base);
        exp >>= 1;
      }
    }
    const s = inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63;
    sbox[x] = s & 0xff;
  }
  return sbox;
}

const SBOX = buildSbox();
const INV_SBOX = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[SBOX[i]] = i;
  return t;
})();

function expandKey(key) {
  const w = new Uint8Array(176);
  w.set(key, 0);
  let rcon = 1;
  for (let bytes = 16; bytes < 176; bytes += 4) {
    let t0 = w[bytes - 4];
    let t1 = w[bytes - 3];
    let t2 = w[bytes - 2];
    let t3 = w[bytes - 1];
    if (bytes % 16 === 0) {
      const tmp = t0;
      t0 = SBOX[t1] ^ rcon;
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
      rcon = gfMul(rcon, 2);
    }
    w[bytes] = w[bytes - 16] ^ t0;
    w[bytes + 1] = w[bytes - 15] ^ t1;
    w[bytes + 2] = w[bytes - 14] ^ t2;
    w[bytes + 3] = w[bytes - 13] ^ t3;
  }
  return w;
}

function addRoundKey(state, w, round) {
  const off = round * 16;
  for (let i = 0; i < 16; i++) state[i] ^= w[off + i];
}

function invSubBytes(state) {
  for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i]];
}

function invShiftRows(state) {
  // state[r + 4*c]，第 r 行循环右移 r 格
  const copy = state.slice();
  for (let r = 1; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      state[r + 4 * c] = copy[r + 4 * ((c - r + 4) % 4)];
    }
  }
}

function invMixColumns(state) {
  for (let c = 0; c < 4; c++) {
    const i = 4 * c;
    const a0 = state[i];
    const a1 = state[i + 1];
    const a2 = state[i + 2];
    const a3 = state[i + 3];
    state[i] = gfMul(a0, 14) ^ gfMul(a1, 11) ^ gfMul(a2, 13) ^ gfMul(a3, 9);
    state[i + 1] = gfMul(a0, 9) ^ gfMul(a1, 14) ^ gfMul(a2, 11) ^ gfMul(a3, 13);
    state[i + 2] = gfMul(a0, 13) ^ gfMul(a1, 9) ^ gfMul(a2, 14) ^ gfMul(a3, 11);
    state[i + 3] = gfMul(a0, 11) ^ gfMul(a1, 13) ^ gfMul(a2, 9) ^ gfMul(a3, 14);
  }
}

function decryptBlock(block, w) {
  const state = Uint8Array.from(block);
  addRoundKey(state, w, 10);
  for (let round = 9; round >= 1; round--) {
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, w, round);
    invMixColumns(state);
  }
  invShiftRows(state);
  invSubBytes(state);
  addRoundKey(state, w, 0);
  return state;
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  if (clean.length === 0 || clean.length % 2 !== 0) {
    throw new Error('invalid hex input');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  }
  return out;
}

/**
 * AES-128-CBC 解密（无填充处理），等价于 slowAES.decrypt(cipher, 2, key, iv)。
 * @returns {string} 小写十六进制
 */
export function aesCbcDecryptHex(keyHex, ivHex, cipherHex) {
  const key = hexToBytes(keyHex);
  const iv = hexToBytes(ivHex);
  const cipher = hexToBytes(cipherHex);
  if (key.length !== 16) throw new Error('AES-128 key must be 16 bytes');
  if (iv.length !== 16) throw new Error('AES IV must be 16 bytes');
  if (cipher.length === 0 || cipher.length % 16 !== 0) {
    throw new Error('ciphertext length must be a multiple of 16 bytes');
  }
  const w = expandKey(key);
  const out = new Uint8Array(cipher.length);
  let prev = iv;
  for (let off = 0; off < cipher.length; off += 16) {
    const block = cipher.subarray(off, off + 16);
    const dec = decryptBlock(block, w);
    for (let i = 0; i < 16; i++) out[off + i] = dec[i] ^ prev[i];
    prev = block;
  }
  return bytesToHex(out);
}

/**
 * 检测响应文本是否为 slowAES/testcookie 浏览器校验页。
 * @returns {{ keyHex: string, ivHex: string, cipherHex: string, target: string|null }|null}
 */
export function detectChallenge(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 200000) return null;
  if (!/slowAES/i.test(text) || !/toNumbers/i.test(text) || !/__test/i.test(text)) return null;

  // 精确匹配 a / b / c 三个变量
  let m = text.match(
    /a\s*=\s*toNumbers\(\s*["']([0-9a-fA-F]+)["']\s*\)\s*,\s*b\s*=\s*toNumbers\(\s*["']([0-9a-fA-F]+)["']\s*\)\s*,\s*c\s*=\s*toNumbers\(\s*["']([0-9a-fA-F]+)["']\s*\)/i
  );
  if (!m) {
    const all = Array.from(text.matchAll(/toNumbers\(\s*["']([0-9a-fA-F]{32})["']\s*\)/g)).map((x) => x[1]);
    if (all.length < 3) return null;
    m = [null, all[0], all[1], all[2]];
  }

  const targetMatch = text.match(/location\.href\s*=\s*["']([^"']+)["']/i);
  let target = targetMatch ? targetMatch[1] : null;
  if (target) {
    target = target.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }

  return { keyHex: m[1].toLowerCase(), ivHex: m[2].toLowerCase(), cipherHex: m[3].toLowerCase(), target };
}

/**
 * 计算挑战页对应的 __test Cookie 值。
 */
export function solveChallenge(challenge) {
  return aesCbcDecryptHex(challenge.keyHex, challenge.ivHex, challenge.cipherHex);
}
