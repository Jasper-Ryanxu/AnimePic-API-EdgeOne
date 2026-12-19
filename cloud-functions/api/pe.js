import { handleRandomRequest } from '../_lib/core.js';

/**
 * 竖图接口（兼容原站 /api/pe）
 * /api/pe              随机竖图（302 跳转到加速站图片地址）
 * /api/pe?type=young   只返回适合青少年的竖图
 * /api/pe?json=1       返回 JSON：{"url": "https://<加速域名>/uploads/xx.jpg"}
 */
export function onRequest(context) {
  return handleRandomRequest(context, { folder: 'pe', allowYoung: true });
}
