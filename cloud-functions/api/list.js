import { handleListRequest } from '../_lib/core.js';

/**
 * 图库全量地址列表（供缓存预热脚本与调试使用）
 * /api/list                      返回 JSON：{ count, base, urls: ["https://<加速域名>/uploads/xx.jpg", ...] }
 * /api/list?folder=pc           只返回横图
 * /api/list?folder=pe           只返回竖图
 * /api/list?format=txt          每行一个完整图片地址
 */
export function onRequest(context) {
  return handleListRequest(context);
}
