import type { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * 包装异步处理器，自动捕获 Promise 异常并交给全局错误中间件。
 */
export const asyncHandler = (
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler => {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
};

export * from './httpClient';
export * from './sanitize';
