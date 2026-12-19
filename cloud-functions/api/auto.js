import { handleRandomRequest } from '../_lib/core.js';

/**
 * 自适应兼容接口（兼容原站 /api/auto）
 * /api/auto               按设备选择图库：电脑返回横图（pc），手机返回竖图（pe）
 * /api/auto?device=pc|pe  强制指定横图 / 竖图
 * /api/auto?type=young    只返回适合青少年的图片
 * /api/auto?json=1        返回 JSON：{"url": "https://<加速域名>/uploads/xx.jpg"}
 */
export function onRequest(context) {
  return handleRandomRequest(context, { auto: true });
}
