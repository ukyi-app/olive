// 자료 하나를 도구 없는 Claude Code에 한 번 보이고 끝을 닫힌 값으로 돌려준다. 상한과 답의 자격 검사만 정하고, 띄우기와 판정은 src/claude/ask.ts가 한다.
// 끊긴 답이나 한도에서 다시 묻는 길을 더하지 않는다. answered가 아닌 끝은 모두 리뷰하지 못한 것이다.
import { type AskLimits, type AskOptions, askClaude, type StopReason } from "../claude/ask.ts";
import { echoesCredential } from "../claude/credential-echo.ts";
import { SYSTEM_PROMPT } from "./instructions.ts";
import { REVIEW_MODEL } from "./model.ts";

// 자료의 상한(MATERIAL_MAX_BYTES)을 토큰으로 어림한 32,768에 시스템 지시와 Claude Code가 붙이는 글의 몫을 더했다.
const INPUT_TOKENS = 36_000;
const OUTPUT_TOKENS = 32_000;
export const REVIEW_LIMITS: AskLimits = {
  totalMs: 15 * 60_000,
  graceMs: 3_000,
  tokens: INPUT_TOKENS + OUTPUT_TOKENS,
  outputTokens: OUTPUT_TOKENS,
  lineBytes: 1024 * 1024,
  // 답과 생각의 조각마다 한 줄이 온다. 출력의 상한까지 쓴 정상 답이 여기서 끊기지 않을 크기다.
  streamBytes: 32 * 1024 * 1024,
};

export interface ReviewOptions extends Omit<AskOptions, "model" | "system" | "material" | "limits"> {
  // makeMaterial이나 makePullMaterial이 낸 바이트 그대로. 비밀 검사를 지난 변경에서 나온 것이어야 한다.
  readonly material: Uint8Array;
}
export type ReviewStop = StopReason | "credential_in_answer";
export type ReviewEnd = { readonly kind: "answered"; readonly answer: Uint8Array } | { readonly kind: "stopped"; readonly reason: ReviewStop; readonly resetsAt: number | null };

export async function runReview({ material, ...options }: ReviewOptions): Promise<ReviewEnd> {
  // 자료는 늘 온전한 UTF-8이라 글로 바꿔도 표준 입력에는 같은 바이트가 간다. 영수증의 material_digest가 그 바이트를 가리킨다.
  const end = await askClaude({ ...options, model: REVIEW_MODEL, system: SYSTEM_PROMPT, material: Buffer.from(material).toString("utf8"), limits: REVIEW_LIMITS });
  if (end.kind === "stopped") return end;
  // 조각을 JSON의 이스케이프로 적거나 두 칸에 나눠 적으면 적힌 글에서는 보이지 않는다.
  if ([[end.text], stringsIn(end.text)].some((texts) => echoesCredential(texts, options.auth.token))) return { kind: "stopped", reason: "credential_in_answer", resetsAt: null };
  return { kind: "answered", answer: new TextEncoder().encode(end.text) };
}

// JSON에 든 글자 값 전부. JSON이 아니면 없다: 그런 답은 결과의 검사(review.ts)가 버린다.
function stringsIn(text: string): readonly string[] {
  const strings: string[] = [];
  try {
    JSON.parse(text, (_, value: unknown) => {
      if (typeof value === "string") strings.push(value);
      return value;
    });
  } catch {
    return [];
  }
  return strings;
}
