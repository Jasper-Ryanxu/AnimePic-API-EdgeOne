# AnimePic API · EdgeOne Makers 边缘函数加速

为二次元图片站 `https://image.oak-ms.top` 提供 EdgeOne 边缘加速的纯边缘函数项目：只部署 API 与图片分发函数，不包含任何 HTML 页面。接口路径、参数、返回格式与原站 PHP 版本完全兼容。

## 加速原理

| 请求 | 处理方式 | 缓存策略 |
| --- | --- | --- |
| `/api/pc`、`/api/pe`、`/api/auto` | 在加速站侧读取 TXT 图库列表并随机选图，返回加速站域名下的图片地址 | TXT 列表进程内缓存 60 秒；并发回源合并为一次；源站异常时使用旧列表兜底 10 分钟；接口响应不缓存 |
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
| `/api/auto` | 在横图、竖图全量列表中随机返回 |
| `/api/auto?json=1` | 以 JSON 返回自适应图片地址 |
| `/api/info` | 返回当前源站配置、缓存策略与各图库列表缓存状态 |
| `/uploads/<文件名>.<后缀>` | 图片回源代理与边缘缓存 |

行为与原站保持一致：

- 带任意 `json` 查询参数（如 `?json=1`）时返回 JSON `{"url": "..."}`；否则返回 `302`，`Location` 为图片地址。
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
    │   ├── core.js                # 公共逻辑：TXT 列表缓存、随机选图、图片代理
    │   └── challenge.js           # 主机商浏览器校验（slowAES / __test Cookie）求解
    ├── api
    │   ├── pc.js                  # /api/pc
    │   ├── pe.js                  # /api/pe
    │   ├── auto.js                # /api/auto
    │   └── info.js                # /api/info
    └── uploads
        └── [[default]].js         # /uploads/* 图片回源代理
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

## 环境变量（可选）

在 EdgeOne Makers 项目设置的「环境变量」中配置，不配置时使用默认值。

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ORIGIN_BASE` | `https://image.oak-ms.top` | 源站地址；TXT 列表固定读取 `${ORIGIN_BASE}/data/txt/...`，图片固定回源 `${ORIGIN_BASE}/uploads/...` |
| `PUBLIC_BASE` | 空（自动取请求域名） | 对外输出的图片地址前缀；绑定自定义域名后无需配置，若需固定输出某个域名可设置，例如 `https://api.oak-ms.top` |
| `LIST_TTL_MS` | `60000` | TXT 列表进程内缓存时间（毫秒） |
| `LIST_STALE_MS` | `600000` | 源站异常时允许继续使用旧列表的最长时间（毫秒） |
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
- 源站审核通过的新图片会写入 TXT 并在图片编号分配后立刻可访问；加速站最多在 `LIST_TTL_MS`（默认 60 秒）内感知到列表变化。
- 下架图片会从 TXT 中移除，加速站列表刷新后不再返回该图片；由于图片使用长期缓存，已缓存到 CDN/浏览器的旧图片 URL 仍可能在缓存有效期内被直接访问（与所有 CDN 缓存行为一致）。
- EdgeOne Makers 的 Cloud Functions 按地域部署，源站与用户之间的慢速链路由 EdgeOne 边缘节点与回源链路替换；源站本身故障（如 5xx）时加速站无法凭空生成图片，会如实返回错误。
