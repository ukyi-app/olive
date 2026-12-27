// 부탁 하나로 PR이나 이슈의 글을 모으고, 모델에 한 번 보이고, 결과 하나를 돌려준다. 까닭의 표와 부르는 쪽이 갖출 것은 role.md에 있다.
// 검사를 지나지 못한 답은 통째로 버린다. 고쳐서 받거나 다시 묻는 길을 더하지 않는다: 남의 글이 고칠 때까지 되풀이해 시도할 수 있다.
import type { AskEnd } from "../claude/ask.ts";
import type { Result } from "../contract/v1/index.ts";
import { type ReaderOptions, runReader } from "./claude.ts";
import { collect, type Collected, type Target } from "./collect.ts";
import { READER_LIMITS } from "./limits.ts";
import { materialOf } from "./prompt.ts";
import { readRequest } from "./request.ts";
import { checkResult } from "./result.ts";
import { failedResult, readResult } from "./role-result.ts";

export interface RoleOptions extends Omit<ReaderOptions, "material" | "limits"> {
  // 표준 입력으로 받은 바이트.
  readonly input: Uint8Array;
  // 수집만 쓰는 출구 프록시. http://<호스트>:<포트>
  readonly proxy: string;
}

// 바깥에 닿는 두 단계. 시험이 실패를 넣고 부른 횟수를 세는 자리다.
export interface Steps {
  readonly collect: (target: Target, proxy: string, signal: AbortSignal) => Promise<Collected>;
  readonly read: (options: ReaderOptions) => Promise<AskEnd>;
}

export async function runRole({ input, proxy, ...options }: RoleOptions, steps: Steps = { collect, read: runReader }): Promise<Result> {
  const request = readRequest(input);
  if (!request.ok) return failedResult("request", request.reason);
  const collected = await steps.collect(request.target, proxy, options.signal);
  if (!collected.ok) return failedResult("collect", collected.reason, collected.code, collected.retry_at);
  const { batch } = collected;
  const material = materialOf(request.question, batch);
  // 마지막 응답을 푸는 동안 온 신호는 처리기가 아직 돌지 못해 aborted에 없다. 이벤트 루프를 한 바퀴 돌린 뒤에 봐야 모델을 띄우지 않는다.
  await new Promise<void>((resolve) => void setTimeout(resolve, 0));
  if (options.signal.aborted) return failedResult("collect", "cancelled");
  // proxy를 넘기지 않는다: 모델 쪽이 가는 길은 중계 하나다.
  const end = await steps.read({ ...options, material, limits: READER_LIMITS });
  if (end.kind === "stopped") return failedResult("reader", end.reason, end.resetsAt === null ? null : String(end.resetsAt));
  // 같은 실행의 묶음과만 견준다.
  const checked = checkResult(new TextEncoder().encode(end.text), batch);
  if (!checked.ok) return failedResult("result", checked.reason);
  const result = readResult(collected, checked);
  if (result === null) return failedResult("result", "summary_too_long");
  return JSON.stringify(result).includes(options.auth.token) ? failedResult("result", "credential_in_output") : result;
}
