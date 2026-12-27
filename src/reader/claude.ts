// 읽기 역할이 도구 없는 Claude Code에 묻는 자리. 모델과 시스템 지시만 정하고, 띄우기와 판정은 src/claude/ask.ts가 한다.
import { type AskEnd, askClaude, type AskOptions } from "../claude/ask.ts";
import { MODEL } from "../diagnosis/limits.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";

export type ReaderOptions = Omit<AskOptions, "model" | "system">;

export const runReader = (options: ReaderOptions): Promise<AskEnd> => askClaude({ ...options, model: MODEL, system: SYSTEM_PROMPT });
