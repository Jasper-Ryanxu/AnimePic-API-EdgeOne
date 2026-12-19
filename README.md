# AnimePic API · EdgeOne Makers 边缘函数加速

为二次元图片站 `https://image.oak-ms.top` 提供 EdgeOne 边缘加速的纯边缘函数项目：只部署 API 与图片分发函数，不包含任何 HTML 页面。接口路径、参数、返回格式与原站 PHP 版本完全兼容。

## 加速原理

| 请求 | 处理方式 | 缓存策略 |
| --- | --- | --- |
| `/api/pc`、`/api/pe`、`/api/auto` | 在加速站侧读取 TXT 图库列表并随机选图，返回加速站域名下的图片地址 | TXT 列表进程内缓存 5 分钟；并发回源合并为一次；源站异常时使用旧列表兜底 30 分钟；接口响应不缓存 |
| `/uploads/<id>.<ext>` | 回源代理源站图片，首次回源后由 EdgeOne 边缘节点缓存 | 边缘节点缓存 90 天，浏览器缓存 1 年（`immutable`）；浏览器/CDN 命中后不再消耗源站流量 |

源站图片文件名为全局递增编号且永不复用，因此图片内容不会变化，可以安全地长期缓存。

## 接口列表

所有接口均为 `GET`，支持 `HEAD` 与 `OPTIONS`。

| 接口 | 说明 |
| --- | --- |
| `/api/pc` | 随机横图，302 跳转到加速站图片地址 |
| `/api/pc?type=young` | 只返回青少年适应的横图 |
| `/api/pc?json=1` | 返回 `{"url":"https://<加速域名>/uploads/xx.jpg"}` |
| `/api/pe` | 随机竖图，302 跳转 |
| `/api/pe?type=young` | 只返回青少年适应的竖图 |
| `/api/pe?json=1` | 以 JSON 返回竖图地址 |
| `/api/auto` | 按访问设备自适应：**电脑返回随机横图（`pc`）**，**手机返回随机竖图（`pe`）**，302 跳转 |
| `/api/auto?device=pc\|pe` | 强制指定返回横图 / 竖图（不传时按 User-Agent 自动判断；也支持 `desktop` / `mobile`） |
| `/api/auto?type=young` | 自适应图库中只返回青少年适应的图片 |
| `/api/auto?json=1` | 以 JSON 返回自适应图片地址 |
| `/api/info` | 返回当前源站配置、缓存策略与各图库列表缓存状态 |
| `/api/list` | 返回图库全部图片地址列表（供预热脚本与调试），支持 `?folder=pc\|pe\|auto`、`?format=txt` |
| `/uploads/<文件名>.<后缀>` | 图片回源代理与边缘缓存 |

行为与原站保持一致：

- 带任意 `json` 查询参数（如 `?json=1`）时返回 JSON `{"url": "..."}`；否则返回 `302`，`Location` 为图片地址。
- 随机接口响应统一带 `Cache-Control: no-store`，浏览器/CDN 不会缓存 API 结果；每次请求都会重新随机选图。
- `/api/auto` 按设备选择图库（电脑 → `pc/images`，手机 → `pe/images`），不再把横图和竖图混在一起随机，因此电脑端不会返回竖图；可用 `?device=pc` 或 `?device=pe` 强制指定。
- 图库为空时返回 `404`，正文 `no images available`。
- 仅允许 `/uploads/<字母数字文件名>.<jpg|jpeg|png|gif|webp|avif|bmp>`；`/uploads/pending/` 待审核目录与路径穿越请求一律 `404`。
- 源站不可用时，API 在无可用缓存列表的情况下返回 `502`；图片代理返回 `502`，且不会被 CDN 长时间缓存。
- 源站若被 InfinityFree 的浏览器校验页拦截，函数会自动解析 `slowAES.decrypt(c,2,a,b)` 参数并计算 `__test` Cookie 重试；校验 Cookie 在实例内复用约 5 小时。若仍失败则按源站不可用处理（返回 `502` / 使用旧列表），不会把 HTML 校验页当成列表或图片缓存，也不会把它放进 `Location` 跳转地址。

## 目录结构

```text
.
├── edgeone.json                   # Makers 配置：Node 版本、边缘缓存、函数超时
└── cloud-functions
    ├── _lib
    │   └── core.js                # 公共逻辑：浏览器校验求解、TXT 列表缓存、随机选图、图片代理
    ├── api
    │   ├── pc.js                  # /api/pc
    │   ├── pe.js                  # /api/pe
    │   ├── auto.js                # /api/auto
    │   ├── info.js                # /api/info
    │   └── list.js                # /api/list（图库全量列表，用于预热）
    └── uploads
        └── [[default]].js         # /uploads/* 图片回源代理
scripts
└── warmup.mjs                     # 边缘缓存预热脚本（Node.js 18+，无第三方依赖）
```

## 部署到 EdgeOne Makers

1. 将本仓库推送到 GitHub（默认分支 `main`）。
2. 进入 EdgeOne Makers 控制台，选择「从 Git 仓库导入」，选择本仓库。
3. 构建配置保持默认即可（纯 Node.js 边缘函数，无静态页面、无需构建命令）：
   - 根目录：`./`
   - 输出目录：`./`（仓库根目录）
   - Node 版本：`22.11.0`（已写入 `edgeone.json`）
4. 部署完成后绑定自定义域名（例如 `api.oak-ms.top`），开启 HTTPS。
5. 之后每次推送到 `main` 都会自动重新部署；重新部署会清空 Makers 边缘缓存。
6. 根路径 `/` 未提供页面（本项目不含 HTML），访问时返回 404 属正常现象；请直接访问 `/api/...` 接口。

首次部署后建议先访问 `https://<加速域名>/api/info` 确认源站配置与接口状态。

> 绑定自定义域名后，请在「项目设置 → 环境变量」为生产环境添加 `PUBLIC_BASE=https://<你的加速域名>`（如 `https://edgeone.image.oak-ms.top`），然后重新部署一次。环境变量修改只对新部署生效。控制台里 `*.qcloudteo.com` 是内部预览域名，不保证可公开访问，外部请始终使用自定义域名。

## 环境变量（可选）

在 EdgeOne Makers 项目设置的「环境变量」中配置，不配置时使用默认值。

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ORIGIN_BASE` | `https://image.oak-ms.top` | 源站地址；TXT 列表固定读取 `${ORIGIN_BASE}/data/txt/...`，图片固定回源 `${ORIGIN_BASE}/uploads/...` |
| `PUBLIC_BASE` | 空（自动取请求域名） | 对外输出的图片地址前缀（影响 `Location` 跳转与 `?json=1` 里的 `url`）。**绑定自定义域名后必须设置为该域名**，例如 `https://edgeone.image.oak-ms.top`；否则 EdgeOne 传入的 Host 可能是内部预览域名 `*.qcloudteo.com`，导致返回的图片地址变成该内部域名 |
| `LIST_TTL_MS` | `300000` | TXT 列表进程内缓存时间（毫秒，默认 5 分钟） |
| `LIST_STALE_MS` | `1800000` | 源站异常时允许继续使用旧列表的最长时间（毫秒，默认 30 分钟） |
| `UPSTREAM_TIMEOUT_MS` | `12000` | 单次回源超时（毫秒），失败会自动重试一次 |

## 验证方式

```bash
# 查看加速站配置与列表缓存状态
curl "https://<加速域名>/api/info"

# JSON 模式应返回加速域名下的图片地址
curl "https://<加速域名>/api/pc?json=1"

# 302 模式应跳转到加速域名下的图片地址
curl -I "https://<加速域名>/api/pc?type=young"

# 图片首次访问回源，之后命中 CDN；响应头含 Cache-Control: public, max-age=31536000, immutable
curl -I "https://<加速域名>/uploads/1.jpg"
```

## 注意事项

- 源站的 `/data/txt/pc/images.txt`、`/data/txt/pc/young.txt`、`/data/txt/pe/images.txt`、`/data/txt/pe/young.txt` 必须可被公网匿名读取（原站 `.htaccess` 已开放）。
- 源站审核通过的新图片会写入 TXT 并在图片编号分配后立刻可访问；加速站最多在 `LIST_TTL_MS`（默认 5 分钟）内感知到列表变化。
- 下架图片会从 TXT 中移除，加速站列表刷新后不再返回该图片；由于图片使用长期缓存，已缓存到 CDN/浏览器的旧图片 URL 仍可能在缓存有效期内被直接访问（与所有 CDN 缓存行为一致）。
- EdgeOne Makers 的 Cloud Functions 按地域部署，源站与用户之间的慢速链路由 EdgeOne 边缘节点与回源链路替换；源站本身故障（如 5xx）时加速站无法凭空生成图片，会如实返回错误。

## 性能优化：让加速真正快起来

部署后如果感觉「跟没代理差不多」，先看下面几点（均为实测结论）：

### 1. 确认边缘缓存是否命中

```bash
curl -I "https://<加速域名>/uploads/390.webp" | grep -iE "HTTP/|eo-cache-status|age|cache-control"
```

- 出现 `eo-cache-status: Cache Hit` + `age` 递增：该节点已经缓存，后续请求不再回源；
- 出现 `eo-cache-status: Cache Miss`：这张图在这个节点是第一次被请求，函数会完整回源拉取慢源站，**首次一定慢**（源站单张可能要几秒甚至超时）。

### 2. 首次访问慢 → 部署后跑一次预热

随机接口每次返回不同图片，图库有数百张，用户随机访问时大部分图片都是 Cache Miss。部署（或重新部署，重新部署会清空缓存）后执行一次预热，把全部图片提前拉进边缘缓存：

```bash
node scripts/warmup.mjs https://<加速域名>
# 可指定范围与并发
node scripts/warmup.mjs https://<加速域名> --folder pc --concurrency 6
```

脚本通过 `/api/list` 拿到全部图片地址，并发 GET 每张图（读完响应体确保缓存写入），逐张显示大小/耗时/Hit 或 Miss，失败的图片会列出来，可重复运行补齐。预热后用户首次访问就是 Cache Hit。

> 说明：EdgeOne 边缘缓存按节点存储，预热会让你当前所在节点变热；其他地域节点在首次访问后同样会命中。

### 3. 图片文件太大（最主要的体感瓶颈）

实测图库单张图片体积从 `0.27MB` 到 `3.63MB` 不等，很多在 1MB 以上。CDN 只缩短了「用户 ↔ 源站」的链路，**不会缩小文件**：一张 3.6MB 的图即使在边缘命中、TTFB 很快，下载完仍要几秒。

建议在上传/存量图片侧做压缩（收益最大）：

- 最大边长限制到 1600~1920px，转 WebP 质量 78~82（或 JPEG 质量 82），普通二次元插画可从 3MB 降到 200~500KB；
- 源站 `/workspace/site` 的上传逻辑目前只做 `getimagesize` 校验、未做重编码压缩，存量图也未压缩，可按需增加。
- 图片内容变化后（压缩/替换）需要换新文件名或刷新 EdgeOne 缓存（因为图片按 90 天长期缓存）。

### 4. API 接口本身的耗时

`/api/pc`、`/api/pe`、`/api/auto` 每次请求都要执行边缘函数（响应 `Cache-Control: no-store`，不缓存，否则就不随机了）。实测函数调用 TTFB 在 `0.4~1.5s`，主要来自 Makers 函数调度/冷启动以及首次回源 TXT 列表；这是函数平台侧开销，无法完全消除。可做的优化：

- 列表默认缓存已从 60 秒提高到 5 分钟，旧数据兜底 30 分钟，减少回源 TXT 次数；
- 冷实例首次仍可能稍慢，可通过定时 ping `/api/info` 保持实例活跃；
- 若业务允许短时间重复，可自行在客户端缓存 API 结果 1~2 秒。

### 5. 不要给图片地址加查询参数

EdgeOne 的缓存 key 包含查询字符串。给 `/uploads/1.jpg` 拼 `?v=1`、`?t=...` 会视为新资源并 Cache Miss 回源。接口返回的图片地址本身不带参数，请直接使用。

### 6. 节点地域与套餐

实测自定义域名解析到 EdgeOne 海外节点（新加坡），中国大陆用户访问需跨境，延迟和吞吐取决于运营商链路与套餐规格。若需要国内节点加速，需在 EdgeOne 控制台按产品要求开通/备案（Makers 免费版不提供中国大陆节点加速保证）。在现有条件下，完成「预热 + 图片压缩」是最有效的提升手段。
