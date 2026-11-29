import type { Request, Response } from 'express';
import { asyncHandler } from '../utils';
import { deepseekSearch, runSearchAndAnswer, runAgentTurn } from '../services';

export const healthCheck = (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
};

/** 网页搜索 web-search：POST /api/search */
export const searchWeb = asyncHandler(async (req, res) => {
  const { query, count, needContent } = (req.body ?? {}) as {
    query?: unknown;
    count?: unknown;
    needContent?: unknown;
  };
  if (typeof query !== 'string' || query.trim() === '') {
    res.status(400).json({ success: false, message: "'query' 不能为空" });
    return;
  }
  const results = await deepseekSearch.search({
    query,
    count: typeof count === 'number' ? count : undefined,
    need_content: typeof needContent === 'boolean' ? needContent : undefined,
  });
  res.json({ success: true, data: results });
});

/** 网页抓取 web-fetch：POST /api/fetch */
export const fetchWeb = asyncHandler(async (req, res) => {
  const { url } = (req.body ?? {}) as { url?: unknown };
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
    res.status(400).json({
      success: false,
      message: "'url' 必须是 http:// 或 https:// 开头的字符串",
    });
    return;
  }
  const startedAt = Date.now();
  const page = await deepseekSearch.fetchPage(url.trim());
  res.json({
    success: true,
    data: {
      url: url.trim(),
      title: page.title,
      chars: page.content.length,
      durationMs: Date.now() - startedAt,
      content: page.content,
    },
  });
});

/** 搜索问答：POST /api/chat（两段式，默认让模型自己决定是否联网） */
export const chatWithSearch = asyncHandler(async (req, res) => {
  const { message, forceSearch, forceFetch } = (req.body ?? {}) as {
    message?: unknown;
    forceSearch?: unknown;
    forceFetch?: unknown;
  };
  if (typeof message !== 'string' || message.trim() === '') {
    res.status(400).json({ success: false, message: "'message' 不能为空" });
    return;
  }
  const turn = await runAgentTurn(message, {
    forceSearch: forceSearch === true,
    forceFetch: forceFetch === true,
  });
  res.json({ success: true, data: turn });
});

/** 兼容旧接口：固定「先搜索 → 再回答」 */
export const chatSearchOnly = asyncHandler(async (req, res) => {
  const { message } = (req.body ?? {}) as { message?: unknown };
  if (typeof message !== 'string' || message.trim() === '') {
    res.status(400).json({ success: false, message: "'message' 不能为空" });
    return;
  }
  const turn = await runSearchAndAnswer(message);
  res.json({ success: true, data: turn });
});
