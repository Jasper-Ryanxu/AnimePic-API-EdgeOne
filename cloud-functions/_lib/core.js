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
const DEFAULT_LIST_TTL_MS = 60 * 1000; // TXT 列表缓存 60 秒
const DEFAULT_LIST_STALE_MS = 10 * 60 * 1000; // 源站异常时允许使用陈旧列表 10 分钟
const DEFAULT_UPSTREAM_TIMEOUT_MS = 12 * 1000;
const IMAGE_CACHE_SECONDS = 31536000; // 文件名全局递增不复用，图片可缓存一年
const ACCELERATOR_HEADER = 'EdgeOne-Makers';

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

function parseList(text) {
  const lines = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}

async function fetchText(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        accept: 'text/plain,*/*;q=0.8',
        'cache-control': 'no-cache',
        'user-agent': 'AnimePic-EdgeOne-Proxy/1.0',
      },
    });
  } finally {
    clearTimeout(timer);
  }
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
        const res = await fetchText(url, cfg.upstreamTimeout);
        if (!res.ok) {
          await cancelBody(res);
          const err = new Error(`origin txt ${key} responded ${res.status}`);
          err.status = res.status;
          throw err;
        }
        const text = await res.text();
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

  const specs = [];
  if (opts.auto) {
    specs.push('pc/images', 'pe/images');
  } else {
    const folder = opts.folder === 'pe' ? 'pe' : 'pc';
    const isYoung = !!opts.allowYoung && reqUrl.searchParams.get('type') === 'young';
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
        auto: ['/api/auto', '/api/auto?json=1'],
        image: '/uploads/<id>.<ext>',
      },
      lists,
    },
    200,
    undefined,
    request.method === 'HEAD'
  );
}

/* ---------------- /uploads/* 图片回源代理 ---------------- */

async function fetchOriginImage(url, cfg) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.upstreamTimeout);
    try {
      const res = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'cache-control': 'no-cache',
          'user-agent': 'AnimePic-EdgeOne-Proxy/1.0',
        },
      });
      clearTimeout(timer);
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
      clearTimeout(timer);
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
  extractAcceleratedPath,
  buildAcceleratedUrl,
  getPublicOrigin,
  getConfig,
  getStore,
};
