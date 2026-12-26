// 이 세션을 계속 써도 되는가. 넣은 말 가운데 잊은 것이 있거나 가장 이른 원문 만료가 가까우면 끝낼 세션이다. 세션 박자는 그
// 세션을 새로 열고, 세션 입력 보내기는 그 세션에 더 넣지 않는다. 둘이 따로 판단하면 끝낼 세션에 말을 넣은 뒤 그 말의 턴을 끊는다.
import type { Ledger } from "../../ledger/index.ts";

// 세션에 넣은 말의 원문 만료까지 이만큼 남으면 세션을 새로 연다. 본체의 대화 기록은 원문의 사본이라 만료를 넘겨 남으면 안 되고, 세션 실행기가
// 정지를 받아 본체를 끝낼 시간이 있어야 한다.
export const INPUT_EXPIRY_LEAD_MS = 60_000;

export type SessionEnding = "input_forgotten" | "input_expiring";

// null은 계속 써도 된다는 뜻이고, unknown은 장부를 읽지 못했거나 세션을 시작한 적이 없는 실행이거나 답의 꼴이 다르다는 뜻이다. 던지지 않는다.
export function sessionEnding(ledger: Pick<Ledger, "sessionSource">, runId: string, now: number): SessionEnding | null | "unknown" {
  try {
    const source = ledger.sessionSource({ runId });
    if (!source.known || source.value === null) return "unknown";
    const { expiresAt, forgotten } = source.value;
    if (typeof forgotten !== "boolean" || (expiresAt !== null && !(Number.isSafeInteger(expiresAt) && expiresAt > 0))) return "unknown";
    if (forgotten) return "input_forgotten";
    return expiresAt !== null && expiresAt - now <= INPUT_EXPIRY_LEAD_MS ? "input_expiring" : null;
  } catch {
    return "unknown";
  }
}
