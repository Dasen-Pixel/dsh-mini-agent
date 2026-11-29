import type { Request, Response, NextFunction } from 'express';
import { HttpError } from '../utils';

/**
 * 全局错误处理中间件。
 * 注意：必须保留 4 个参数，Express 才能识别为错误处理中间件。
 * - HttpError（HTTP 客户端收到非 2xx）：透传上游状态码与错误详情
 * - 其他错误：统一返回 500
 */
export const errorHandler = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
) => {
  if (err instanceof HttpError) {
    console.error(`[HttpError] ${err.message}`, err.body ?? '');
    res.status(err.status).json({ message: err.message, detail: err.body });
    return;
  }
  console.error(err);
  res.status(500).json({ message: 'Internal Server Error' });
};
