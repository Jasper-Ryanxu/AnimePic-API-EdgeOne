import { handleRandomRequest } from '../_lib/core.js';

/**
 * 横图接口（兼容原站 /api/pc）
 * /api/pc              随机横图（302 跳转到加速站图片地址）
 * /api/pc?type=young   只返回适合青少年的横图
 * /api/pc?json=1       返回 JSON：{"url": "https://<加速域名>/uploads/xx.jpg"}
 */
export function onRequest(context) {
  return handleRandomRequest(context, { folder: 'pc', allowYoung: true });
}
