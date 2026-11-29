import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';

import routes from './routes';
import { notFound } from './middlewares/notFound';
import { errorHandler } from './middlewares/errorHandler';

const app = express();

// 基础安全头
app.use(helmet());
// 跨域
app.use(cors());
// 请求日志
app.use(morgan('dev'));
// 解析请求体
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 业务路由统一挂载在 /api 前缀下
app.use('/api', routes);

// 404 与全局错误处理（放在所有路由之后）
app.use(notFound);
app.use(errorHandler);

export default app;
