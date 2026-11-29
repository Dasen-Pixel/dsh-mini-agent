import { Router } from 'express';
import { healthCheck, searchWeb, fetchWeb, chatWithSearch, chatSearchOnly } from '../controllers';

const router = Router();

// 健康检查
router.get('/health', healthCheck);

// web-search：DeepSeek Search API
router.post('/search', searchWeb);

// web-fetch：DeepSeek Fetch API（抓取网页转 Markdown 正文）
router.post('/fetch', fetchWeb);

// 搜索问答：两段式 agent（规划 → 搜索 → 按需抓取 → 作答）
router.post('/chat', chatWithSearch);

// 搜索问答（固定先搜再答，兼容旧调用）
router.post('/chat/search-only', chatSearchOnly);

export default router;
