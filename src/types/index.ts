/**
 * 全局共享的类型定义（接口、类型别名、枚举等）。
 */

/** 统一的 API 响应结构 */
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  message?: string;
}
