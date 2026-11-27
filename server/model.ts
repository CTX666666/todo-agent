import OpenAI from "openai";

export const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";

export class MissingModelKeyError extends Error {
  constructor() {
    super("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  }
}

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new MissingModelKeyError();
  return new OpenAI({ apiKey, baseURL: "https://api.deepseek.com" });
}
