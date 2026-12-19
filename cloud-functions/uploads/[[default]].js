import { handleImageRequest } from '../_lib/core.js';

/**
 * 图片回源代理（/uploads/*）：
 * - 仅放行 /uploads/<文件名>.<jpg|jpeg|png|gif|webp|avif|bmp>，禁止访问 /uploads/pending/
 * - 首次请求回源拉取，响应带一年强缓存头，由 EdgeOne 边缘节点与浏览器长期缓存
 * - 图片文件名在源站全局递增且永不复用，因此缓存内容不会过期失效
 */
export function onRequest(context) {
  return handleImageRequest(context);
}
