// 본체의 도구 learn과, 세션이 받아 간 문장의 기억. undefined면 그 도구가 없다.
import type { ToolHandler } from "../dispatch/tool-calls.ts";
import type { LearnedPorts, ServeLearned } from "./types.ts";

export interface LearnTool {
  readonly handlers: Readonly<Record<string, ToolHandler>>;
  readonly serve: ServeLearned;
  // 그 세션에 내준 문장 가운데 잊은 말에서 온 것이 있는가.
  readonly served: (runId: string) => boolean;
}

export function createLearnTool(_ports: LearnedPorts): LearnTool | undefined {
  return undefined;
}
