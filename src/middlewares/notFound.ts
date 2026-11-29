import type { Request, Response, NextFunction } from 'express';

/**
 * 兜底 404：匹配不到任何路由时返回。
 */
export const notFound = (_req: Request, res: Response, _next: NextFunction) => {
  res.status(404).json({ message: 'Not Found' });
};
