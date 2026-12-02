import { api } from "./api";

export const friendAction = <T,>(action: string, payload: Record<string, unknown> = {}) => api<T>("/friends", { action, ...payload });
export const friendError = (error: unknown) => error instanceof Error ? error.message : "好友服务暂时无法连接";
