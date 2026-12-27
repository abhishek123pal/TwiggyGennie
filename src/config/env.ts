import "dotenv/config";

export const JWT_SECRET = process.env.JWT_SECRET ?? "development-only-change-me";
export const STANDARD_TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const EVAL_TOKEN_TTL_SECONDS = 60 * 60;
export const HIGH_VALUE_LIMIT_RUPEES = 2_000;
export const LLM_BASE_URL = process.env.LLM_BASE_URL ?? "https://api.openai.com/v1";
export const LLM_MODEL = process.env.LLM_MODEL ?? "gpt-4o-mini";

