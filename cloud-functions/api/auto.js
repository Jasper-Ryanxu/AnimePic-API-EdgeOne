import { handleRandomRequest } from '../_lib/core.js';

/**
 * 自适应兼容接口（兼容原站 /api/auto）
 * /api/auto          从横图与竖图全量列表中随机返回
 * /api/auto?json=1   返回 JSON：{"url": "https://<加速域名>/uploads/xx.jpg"}
 */
export function onRequest(context) {
  return handleRandomRequest(context, { auto: true });
}
