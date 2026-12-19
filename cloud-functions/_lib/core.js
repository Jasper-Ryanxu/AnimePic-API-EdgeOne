/**
 * AnimePic EdgeOne 加速站 - 公共核心逻辑
 *
 * 设计目标：
 * 1. API 路由（/api/pc、/api/pe、/api/auto）在 EdgeOne Makers 侧完成随机选图，
 *    只回源读取一次 TXT 列表（进程内缓存 + 过期容忍），不再让每个请求都打到慢速源站。
 * 2. 图片路由（/uploads/xxx）作为回源代理，首次从源站拉取后由 EdgeOne 边缘节点长期缓存，
 *    返回的图片地址统一改写为加速站域名，后续请求直接命中 CDN。
 * 3. 输出格式与原站 PHP 接口保持完全一致（302 跳转 / ?json=1 返回 {"url": "..."} / 404 文本）。
 */

const DEFAULT_ORIGIN = 'https://image.oak-ms.top';
const DEFAULT_LIST_TTL_MS = 5 * 60 * 1000; // TXT 列表缓存 5 分钟
const DEFAULT_LIST_STALE_MS = 30 * 60 * 1000; // 源站异常时允许使用陈旧列表 30 分钟
const DEFAULT_UPSTREAM_TIMEOUT_MS = 12 * 1000;
const IMAGE_CACHE_SECONDS = 31536000; // 文件名全局递增不复用，图片可缓存一年
const ACCELERATOR_HEADER = 'EdgeOne-Makers';
// 使用常见浏览器 UA，降低被主机商浏览器校验拦截的概率；仍被拦截时会自动完成校验
const ORIGIN_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 主机商 __test 校验 Cookie 有效期约 6 小时，这里按 5 小时复用
const CHALLENGE_COOKIE_TTL_MS = 5 * 60 * 60 * 1000;

// 只允许站点生成的标准图片路径：/uploads/<数字或字母文件名>.<图片后缀>
// 明确排除 /uploads/pending/（待审核图片），也天然阻断 ../ 等路径穿越。
const IMAGE_PATH_RE = /^\/uploads\/(?!pending\/)[A-Za-z0-9._-]+\.(?:jpe?g|png|gif|webp|avif|bmp)$/i;

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

/* ---------------- 配置与缓存存储 ---------------- */

// EdgeOne Makers 会在 EventContext.env 中注入项目环境变量，同时兼容本地/其他方式的 process.env
let contextEnv = Object.create(null);

function captureContextEnv(context) {
  if (context && context.env && typeof context.env === 'object') {
    const next = Object.create(null);
    for (const key of Object.keys(context.env)) {
      const val = context.env[key];
      if (typeof val === 'string') next[key] = val;
    }
    contextEnv = next;
  }
}

function envString(name, fallback) {
  const fromContext = contextEnv[name];
  const raw = typeof fromContext === 'string' && fromContext !== '' ? fromContext : process.env[name];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : fallback;
}

function envPositiveInt(name, fallback) {
  const raw = envString(name, '');
  const v = parseInt(raw, 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function getConfig() {
  let origin = envString('ORIGIN_BASE', DEFAULT_ORIGIN);
  if (!/^https?:\/\//i.test(origin)) {
    origin = 'https://' + origin;
  }
  return {
    origin: origin.replace(/\/+$/, ''),
    publicBase: envString('PUBLIC_BASE', '').replace(/\/+$/, ''),
    listTtl: envPositiveInt('LIST_TTL_MS', DEFAULT_LIST_TTL_MS),
    listStale: envPositiveInt('LIST_STALE_MS', DEFAULT_LIST_STALE_MS),
    upstreamTimeout: envPositiveInt('UPSTREAM_TIMEOUT_MS', DEFAULT_UPSTREAM_TIMEOUT_MS),
  };
}

function getStore() {
  if (!globalThis.__animepic_edge_store__) {
    globalThis.__animepic_edge_store__ = {
      lists: new Map(), // key: "pc/images" -> { lines, at }
      inflight: new Map(), // key -> Promise
      challenge: { cookie: '', at: 0 }, // 源站浏览器校验 Cookie（__test=...）
    };
  }
  return globalThis.__animepic_edge_store__;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cancelBody(res) {
  try {
    if (res && res.body) {
      await res.body.cancel();
    }
  } catch (_) {
    /* ignore */
  }
}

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
function aesCbcDecryptHex(keyHex, ivHex, cipherHex) {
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
function detectChallenge(text) {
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
function solveChallenge(challenge) {
  return aesCbcDecryptHex(challenge.keyHex, challenge.ivHex, challenge.cipherHex);
}

/* ---------------- 源站请求（自动处理主机商浏览器校验） ---------------- */

function currentChallengeCookie() {
  const st = getStore().challenge;
  if (st && st.cookie && Date.now() - st.at < CHALLENGE_COOKIE_TTL_MS) {
    return st.cookie;
  }
  return '';
}

function rememberChallengeCookie(value) {
  getStore().challenge = { cookie: `__test=${value}`, at: Date.now() };
}

async function fetchWithTimeout(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        ...headers,
        'user-agent': ORIGIN_USER_AGENT,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 请求源站；若遇到 InfinityFree/MyOwnFreeHost 的 slowAES 浏览器校验页，
 * 计算出 __test Cookie 后自动重试一次。返回普通响应或重建的 HTML 响应。
 */
async function fetchFromOrigin(url, cfg, headers) {
  let currentUrl = url;
  let solved = false;

  for (let hop = 0; hop < 5; hop++) {
    const finalHeaders = { ...headers };
    const cookie = currentChallengeCookie();
    if (cookie) finalHeaders.cookie = cookie;

    const res = await fetchWithTimeout(currentUrl, finalHeaders, cfg.upstreamTimeout);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isHtml = ct.includes('text/html') || ct.includes('application/xhtml');
    if (!isHtml) return res;

    const text = await res.text();
    const challenge = detectChallenge(text);
    if (!challenge) {
      // 普通 HTML 页面（错误页等）：按原状态返回，交由调用方拒绝，绝不当作 TXT/图片写入缓存
      return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
    }

    if (solved) {
      throw new Error('origin browser challenge still present after solving');
    }
    const value = solveChallenge(challenge);
    rememberChallengeCookie(value);
    solved = true;

    if (challenge.target) {
      try {
        const targetUrl = new URL(challenge.target, currentUrl);
        const originHost = new URL(cfg.origin).host;
        if (targetUrl.host === originHost) {
          currentUrl = targetUrl.toString();
        }
      } catch (_) {
        /* 保留原 URL */
      }
    }
  }

  throw new Error('too many hops while fetching origin');
}

/* ---------------- 通用请求工具 ---------------- */

function getPublicOrigin(request) {
  const cfg = getConfig();
  if (cfg.publicBase) {
    return cfg.publicBase;
  }
  const u = new URL(request.url);
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || u.host || '')
    .split(',')[0]
    .trim();
  const proto = (request.headers.get('x-forwarded-proto') || u.protocol.replace(':', '') || 'https')
    .split(',')[0]
    .trim();
  return `${proto}://${host}`;
}

function jsonResponse(payload, status, extraHeaders, headOnly) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Accelerator': ACCELERATOR_HEADER,
    ...(extraHeaders || {}),
  };
  return new Response(headOnly ? null : JSON.stringify(payload), { status: status || 200, headers });
}

function preflight(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Range, If-None-Match, If-Modified-Since',
        'Access-Control-Max-Age': '86400',
      },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        Allow: 'GET, HEAD, OPTIONS',
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }
  return null;
}

/* ---------------- TXT 图库列表加载 ---------------- */

function isValidListLine(line) {
  if (/^https?:\/\//i.test(line)) {
    try {
      const u = new URL(line);
      return IMAGE_PATH_RE.test(u.pathname);
    } catch (_) {
      return false;
    }
  }
  return IMAGE_PATH_RE.test(line);
}

function parseList(text) {
  const lines = [];
  const seen = new Set();
  let invalid = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!isValidListLine(line)) {
      invalid++;
      continue;
    }
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  if (invalid > 0) {
    // 防止把 HTML 错误页/校验页当成列表缓存（例如整段 HTML 被当成一条“图片地址”）
    const err = new Error(`origin list contains ${invalid} invalid line(s)`);
    err.code = 'INVALID_LIST';
    throw err;
  }
  return lines;
}

async function fetchText(url, cfg) {
  const res = await fetchFromOrigin(url, cfg, {
    accept: 'text/plain,*/*;q=0.8',
    'cache-control': 'no-cache',
  });
  if (!res.ok) {
    const status = res.status;
    await cancelBody(res);
    const err = new Error(`origin txt responded ${status}`);
    err.status = status;
    throw err;
  }
  const text = await res.text();
  if (detectChallenge(text) || /^\s*<!doctype\s+html|<html[\s>]/i.test(text)) {
    const err = new Error('origin returned HTML page instead of TXT list');
    err.code = 'ORIGIN_HTML';
    throw err;
  }
  return text;
}

/**
 * 读取一个 TXT 列表（pc/images、pc/young、pe/images、pe/young）。
 * - 命中未过期的进程内缓存：直接返回，不回源
 * - 过期的同时发起并发请求：合并为一次回源
 * - 回源失败但存在未超过 listStale 的旧数据：降级返回旧数据（stale）
 */
async function loadList(folder, name) {
  const key = `${folder}/${name}`;
  const cfg = getConfig();
  const store = getStore();
  const now = Date.now();
  const cached = store.lists.get(key);

  if (cached && now - cached.at < cfg.listTtl) {
    return { key, lines: cached.lines, cache: 'hit', ageMs: now - cached.at };
  }

  if (store.inflight.has(key)) {
    return store.inflight.get(key);
  }

  const task = (async () => {
    const url = `${cfg.origin}/data/txt/${folder}/${name}.txt`;
    let lastError = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const text = await fetchText(url, cfg);
        const lines = parseList(text);
        store.lists.set(key, { lines, at: Date.now() });
        return { key, lines, cache: 'refresh', ageMs: 0 };
      } catch (err) {
        lastError = err;
        if (attempt === 0) {
          await sleep(150);
        }
      }
    }

    // 源站故障：在允许的时间窗口内继续使用旧列表，避免接口直接不可用
    if (cached && now - cached.at <= cfg.listStale) {
      console.error(`[list] origin failed for ${key}, serving stale cache:`, lastError && lastError.message);
      return {
        key,
        lines: cached.lines,
        cache: 'stale',
        ageMs: now - cached.at,
        error: lastError ? lastError.message : 'origin failed',
      };
    }

    throw lastError || new Error(`failed to load list ${key}`);
  })();

  store.inflight.set(key, task);
  try {
    return await task;
  } finally {
    store.inflight.delete(key);
  }
}

/* ---------------- 地址改写 ---------------- */

/**
 * 从 TXT 中的原始地址提取加速路径。
 * 仅接受 /uploads/<id>.<ext> 形式的站内图片地址，其他地址原样返回。
 */
function extractAcceleratedPath(line) {
  const raw = String(line || '').trim();
  if (!raw) return null;
  let pathname = '';
  let search = '';
  try {
    const u = new URL(raw, getConfig().origin);
    pathname = u.pathname;
    search = u.search || '';
  } catch (_) {
    if (raw.startsWith('/uploads/')) {
      const idx = raw.indexOf('?');
      pathname = idx >= 0 ? raw.slice(0, idx) : raw;
      search = idx >= 0 ? raw.slice(idx) : '';
    } else {
      return null;
    }
  }
  if (!IMAGE_PATH_RE.test(pathname)) return null;
  return pathname + search;
}

function buildAcceleratedUrl(request, line) {
  const path = extractAcceleratedPath(line);
  if (!path) return String(line || '').trim();
  return getPublicOrigin(request) + path;
}

/* ---------------- /api/pc、/api/pe、/api/auto ---------------- */

/**
 * 判断是否为手机端访问（UA 客户端提示优先，其次 User-Agent 关键字）。
 * 用于 /api/auto 自适应：电脑返回横图，手机返回竖图。
 */
function isMobileRequest(request) {
  if ((request.headers.get('sec-ch-ua-mobile') || '').trim() === '?1') {
    return true;
  }
  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  return /mobi|iphone|ipod|windows phone|iemobile|blackberry|opera mini|webos|symbian/.test(ua);
}

/**
 * /api/auto 的图库目录：电脑 → pc（横图），手机 → pe（竖图）。
 * 支持 ?device=pc 或 ?device=pe 强制指定。
 */
function autoFolderForRequest(request, reqUrl) {
  const device = (reqUrl.searchParams.get('device') || '').trim().toLowerCase();
  if (device === 'pc' || device === 'desktop') return 'pc';
  if (device === 'pe' || device === 'mobile' || device === 'phone') return 'pe';
  return isMobileRequest(request) ? 'pe' : 'pc';
}

/**
 * 随机图片接口处理器。
 * @param {object} context EdgeOne EventContext
 * @param {{ folder?: 'pc'|'pe', allowYoung?: boolean, auto?: boolean }} options
 */
export async function handleRandomRequest(context, options) {
  captureContextEnv(context);
  const request = context && context.request;
  if (!request) {
    return new Response('Bad Request', { status: 400 });
  }
  const early = preflight(request);
  if (early) return early;

  const opts = options || {};
  const reqUrl = new URL(request.url);
  const wantJson = reqUrl.searchParams.has('json');
  const wantYoung = reqUrl.searchParams.get('type') === 'young';

  const specs = [];
  if (opts.auto) {
    // 按设备自适应选库，避免把横图、竖图合并随机后电脑端也返回竖图
    const folder = autoFolderForRequest(request, reqUrl);
    specs.push(`${folder}/${wantYoung ? 'young' : 'images'}`);
  } else {
    const folder = opts.folder === 'pe' ? 'pe' : 'pc';
    const isYoung = !!opts.allowYoung && wantYoung;
    specs.push(`${folder}/${isYoung ? 'young' : 'images'}`);
  }

  const settled = await Promise.allSettled(
    specs.map((spec) => {
      const parts = spec.split('/');
      return loadList(parts[0], parts[1]);
    })
  );

  const lines = [];
  const meta = [];
  let lastError = null;

  for (let i = 0; i < settled.length; i++) {
    const item = settled[i];
    if (item.status === 'fulfilled') {
      const val = item.value;
      for (const line of val.lines) lines.push(line);
      meta.push({ list: val.key, count: val.lines.length, cache: val.cache });
    } else {
      lastError = item.reason;
    }
  }

  const commonHeaders = {
    'X-Accelerator': ACCELERATOR_HEADER,
    'Access-Control-Allow-Origin': '*',
  };

  // 全部列表都加载失败：源站不可用
  if (meta.length === 0 && lastError) {
    console.error('[random] all lists failed:', lastError && lastError.message);
    if (wantJson) {
      return jsonResponse({ error: 'upstream unavailable' }, 502, commonHeaders, request.method === 'HEAD');
    }
    return new Response('upstream unavailable', {
      status: 502,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...commonHeaders,
      },
    });
  }

  // 源站正常但图库为空：保持原站行为，返回 404 + no images available
  if (lines.length === 0) {
    return new Response('no images available', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...commonHeaders,
      },
    });
  }

  const picked = lines[Math.floor(Math.random() * lines.length)];
  const target = buildAcceleratedUrl(request, picked);
  const cacheState = meta.map((m) => `${m.list}:${m.cache}`).join(', ');

  if (wantJson) {
    return jsonResponse(
      { url: target },
      200,
      {
        ...commonHeaders,
        'X-List-Cache': cacheState,
        'X-List-Count': String(lines.length),
      },
      request.method === 'HEAD'
    );
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: target,
      'Cache-Control': 'no-store',
      'X-Accelerator': ACCELERATOR_HEADER,
      'X-List-Cache': cacheState,
      'X-List-Count': String(lines.length),
    },
  });
}

/* ---------------- /api/info ---------------- */

export async function handleInfoRequest(context) {
  captureContextEnv(context);
  const request = context && context.request;
  if (!request) {
    return new Response('Bad Request', { status: 400 });
  }
  const early = preflight(request);
  if (early) return early;

  const cfg = getConfig();
  const store = getStore();
  const now = Date.now();
  const listNames = ['pc/images', 'pc/young', 'pe/images', 'pe/young'];
  const lists = {};

  for (const key of listNames) {
    const hit = store.lists.get(key);
    lists[key] = hit
      ? { cached: true, count: hit.lines.length, ageMs: Math.max(0, now - hit.at) }
      : { cached: false, count: null, ageMs: null };
  }

  return jsonResponse(
    {
      ok: true,
      service: 'AnimePic EdgeOne Accelerator',
      version: '1.0.0',
      origin: cfg.origin,
      publicBase: getPublicOrigin(request),
      cache: {
        listTtlMs: cfg.listTtl,
        listStaleMs: cfg.listStale,
        upstreamTimeoutMs: cfg.upstreamTimeout,
        imageEdgeCacheSeconds: 7776000,
        imageBrowserCacheSeconds: IMAGE_CACHE_SECONDS,
      },
      endpoints: {
        pc: ['/api/pc', '/api/pc?type=young', '/api/pc?json=1'],
        pe: ['/api/pe', '/api/pe?type=young', '/api/pe?json=1'],
        auto: ['/api/auto', '/api/auto?json=1', '/api/auto?device=pc', '/api/auto?device=pe'],
        list: '/api/list',
        image: '/uploads/<id>.<ext>',
      },
      lists,
    },
    200,
    undefined,
    request.method === 'HEAD'
  );
}

/* ---------------- /api/list ---------------- */

/**
 * 图库全量路径列表（供缓存预热脚本与调试使用）。
 * /api/list              默认 auto：pc/images + pe/images 合并去重
 * /api/list?folder=pc    仅横图全量列表
 * /api/list?folder=pe    仅竖图全量列表
 * /api/list?format=txt   返回纯文本，每行一个加速站图片地址
 */
export async function handleListRequest(context) {
  captureContextEnv(context);
  const request = context && context.request;
  if (!request) {
    return new Response('Bad Request', { status: 400 });
  }
  const early = preflight(request);
  if (early) return early;

  const reqUrl = new URL(request.url);
  const folderParam = (reqUrl.searchParams.get('folder') || 'auto').toLowerCase();
  const format = (reqUrl.searchParams.get('format') || 'json').toLowerCase();
  const folders = folderParam === 'pc' ? ['pc'] : folderParam === 'pe' ? ['pe'] : ['pc', 'pe'];

  const settled = await Promise.allSettled(
    folders.map((folder) => loadList(folder, 'images'))
  );

  const paths = [];
  const seen = new Set();
  let lastError = null;
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      for (const line of item.value.lines) {
        const p = extractAcceleratedPath(line);
        if (p && !seen.has(p)) {
          seen.add(p);
          paths.push(p);
        }
      }
    } else {
      lastError = item.reason;
    }
  }

  const commonHeaders = {
    'X-Accelerator': ACCELERATOR_HEADER,
    'Access-Control-Allow-Origin': '*',
  };

  if (paths.length === 0 && lastError) {
    console.error('[list] all lists failed:', lastError && lastError.message);
    return textError(502, 'upstream unavailable', 'no-store', { 'Retry-After': '1' });
  }

  const origin = getPublicOrigin(request);
  const urls = paths.map((p) => origin + p);

  if (format === 'txt') {
    const body = urls.join('\n') + (urls.length ? '\n' : '');
    return new Response(request.method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-List-Count': String(urls.length),
        ...commonHeaders,
      },
    });
  }

  return jsonResponse(
    { count: urls.length, base: origin, urls },
    200,
    { ...commonHeaders, 'X-List-Count': String(urls.length) },
    request.method === 'HEAD'
  );
}

/* ---------------- /uploads/* 图片回源代理 ---------------- */

async function fetchOriginImage(url, cfg) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchFromOrigin(url, cfg, {
        accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'cache-control': 'no-cache',
      });
      if (res.status >= 500 || res.status === 429 || res.status === 408) {
        await cancelBody(res);
        lastError = new Error(`origin image responded ${res.status}`);
        if (attempt === 0) {
          await sleep(200);
          continue;
        }
        throw lastError;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt === 0) {
        await sleep(200);
        continue;
      }
      throw lastError;
    }
  }
  throw lastError || new Error('origin image fetch failed');
}

function textError(status, body, cacheControl, extra) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': cacheControl,
      'Access-Control-Allow-Origin': '*',
      'X-Accelerator': ACCELERATOR_HEADER,
      ...(extra || {}),
    },
  });
}

export async function handleImageRequest(context) {
  captureContextEnv(context);
  const request = context && context.request;
  if (!request) {
    return new Response('Bad Request', { status: 400 });
  }
  const early = preflight(request);
  if (early) return early;

  const reqUrl = new URL(request.url);
  const pathname = reqUrl.pathname;

  // 非标准图片路径（含 /uploads/pending/、路径穿越、非图片后缀）一律 404
  if (!IMAGE_PATH_RE.test(pathname)) {
    return textError(404, 'not found', 'no-store');
  }

  const cfg = getConfig();
  const upstreamUrl = cfg.origin + pathname;
  let upstream;

  try {
    upstream = await fetchOriginImage(upstreamUrl, cfg);
  } catch (err) {
    console.error('[image] origin fetch failed:', pathname, err && err.message);
    return textError(502, 'upstream unavailable', 'no-store', { 'Retry-After': '1' });
  }

  try {
    if (upstream.status === 404 || upstream.status === 410) {
      await cancelBody(upstream);
      return textError(404, 'not found', 'public, max-age=60, s-maxage=60');
    }

    if (!upstream.ok) {
      console.error('[image] origin returned status', upstream.status, pathname);
      await cancelBody(upstream);
      return textError(502, 'upstream unavailable', 'no-store', { 'Retry-After': '1' });
    }

    const originType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = pathname.split('.').pop().toLowerCase();
    const isImageType = originType.startsWith('image/');
    const isGenericType = originType === '' || originType === 'application/octet-stream';

    // 源站若返回 HTML 错误页等非图片内容，不能当作图片缓存
    if (!isImageType && !isGenericType) {
      console.error('[image] unexpected origin content-type:', originType, pathname);
      await cancelBody(upstream);
      return textError(502, 'upstream unavailable', 'no-store', { 'Retry-After': '1' });
    }

    const contentType = isImageType ? originType : MIME_BY_EXT[ext] || 'application/octet-stream';
    const headers = new Headers();
    headers.set('Content-Type', contentType);
    headers.set(
      'Cache-Control',
      `public, max-age=${IMAGE_CACHE_SECONDS}, s-maxage=${IMAGE_CACHE_SECONDS}, immutable`
    );
    headers.set('CDN-Cache-Control', `public, max-age=${IMAGE_CACHE_SECONDS}`);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Accelerator', ACCELERATOR_HEADER);

    const contentLength = upstream.headers.get('content-length');
    const contentEncoding = upstream.headers.get('content-encoding');
    if (contentLength && (!contentEncoding || contentEncoding === 'identity')) {
      headers.set('Content-Length', contentLength);
    }

    if (request.method === 'HEAD') {
      await cancelBody(upstream);
      return new Response(null, { status: 200, headers });
    }

    return new Response(upstream.body, { status: 200, headers });
  } catch (err) {
    console.error('[image] response handling failed:', pathname, err && err.message);
    await cancelBody(upstream);
    return textError(502, 'upstream unavailable', 'no-store', { 'Retry-After': '1' });
  }
}

/* 导出内部工具，便于本地测试 */
export const __internal = {
  parseList,
  isValidListLine,
  fetchFromOrigin,
  currentChallengeCookie,
  extractAcceleratedPath,
  buildAcceleratedUrl,
  getPublicOrigin,
  getConfig,
  getStore,
};
