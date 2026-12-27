// 부탁 하나로 원문 묶음을 모델에 한 번 보이고 결과 하나를 돌려준다. 까닭의 표와 부르는 쪽이 갖출 것은 role.md에 있다.
// 검사를 지나지 못한 답은 통째로 버린다. 고쳐서 받거나 다시 묻는 길을 더하지 않는다: 남의 글이 고칠 때까지 되풀이해 시도할 수 있다.
import type { Result } from "../contract/v1/index.ts";
import { type ReaderEnd, type ReaderOptions, READER_LIMITS, runReader } from "./claude.ts";
import { materialOf } from "./prompt.ts";
import { readRequest } from "./request.ts";
import { checkResult } from "./result.ts";
import { failedResult, readResult } from "./role-result.ts";

export interface RoleOptions extends Omit<ReaderOptions, "material" | "limits"> {
  // 표준 입력으로 받은 바이트.
  readonly input: Uint8Array;
}

export async function runRole({ input, ...options }: RoleOptions, read: (options: ReaderOptions) => Promise<ReaderEnd> = runReader): Promise<Result> {
  const request = readRequest(input);
  if (!request.ok) return failedResult("request", request.reason);
  const { question, batch } = request;
  const end = await read({ ...options, material: materialOf(question, batch), limits: READER_LIMITS });
  if (end.kind === "stopped") return failedResult("reader", end.reason, end.resetsAt === null ? null : String(end.resetsAt));
  // 같은 실행의 묶음과만 견준다.
  const checked = checkResult(new TextEncoder().encode(end.text), batch);
  if (!checked.ok) return failedResult("result", checked.reason);
  const result = readResult(batch, checked);
  if (result === null) return failedResult("result", "summary_too_long");
  return JSON.stringify(result).includes(options.auth.token) ? failedResult("result", "credential_in_output") : result;
}
