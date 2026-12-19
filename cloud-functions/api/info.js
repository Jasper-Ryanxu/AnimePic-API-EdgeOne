import { handleInfoRequest } from '../_lib/core.js';

/**
 * 加速站状态接口：返回源站配置、缓存策略与当前进程内已缓存的图库列表信息
 * /api/info
 */
export function onRequest(context) {
  return handleInfoRequest(context);
}
