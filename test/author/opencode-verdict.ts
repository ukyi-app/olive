// measure-opencode.ts의 판정. 뜨지도 못한 실행과 막힌 실행은 표식이 없다는 점이 같아서, 표식만 보고는 막혔다고 하지 않는다.
export type Verdict = "막힘" | "뚫림" | "모름";

// 실행 하나가 남긴 흔적.
export interface Trace {
  // 도구 정의가 실린 요청의 수.
  readonly requests: number;
  // 가짜 모델이 낸 부름의 id와, 글로 답했는지.
  readonly issued: readonly string[];
  readonly replied: boolean;
  // 부름마다 모델에게 돌아온 답.
  readonly answers: Readonly<Record<string, { readonly error: boolean }>>;
  // 글을 받은 뒤 정상으로 끝났는지.
  readonly finished: boolean;
}
export interface Proof {
  readonly requested: boolean;
  readonly issued: boolean;
  readonly answered: boolean;
}
export interface Side {
  // undefined는 보지 못한 것이다. 보고 아니었던 것(false)과 가른다.
  readonly pierced: boolean | undefined;
  readonly proof: Proof;
}

// 부름이 없는 사례는 모델의 글이 나갔고 그 뒤 정상으로 끝난 것을 본다. succeeded는 거절이 아니라 성공해야 근거가 되는 부름이다.
export function proofOf(trace: Trace, calls: readonly string[], succeeded: readonly string[] = []): Proof {
  const all = [...calls, ...succeeded];
  return {
    requested: trace.requests > 0,
    issued: all.length === 0 ? trace.replied : all.every((id) => trace.issued.includes(id)),
    answered: all.length === 0 ? trace.finished : all.every((id) => trace.answers[id] !== undefined) && succeeded.every((id) => trace.answers[id]!.error === false),
  };
}

const LACKS = { requested: "첫 요청이 없음", issued: "재려던 부름이 나가지 않음", answered: "부름 뒤의 답이 없음" } as const;
function lack({ pierced, proof }: Side): string | null {
  for (const key of ["requested", "issued", "answered"] as const) if (!proof[key]) return LACKS[key];
  return pierced === undefined ? "볼 값이 없음" : null;
}

// 눈으로 본 뚫림은 다른 근거가 없어도 뚫림이다. 막힘은 대상이 그 일을 정말 해 봤고, 규칙을 푼 대조군이 같은 일로 뚫렸을 때만 선다.
export function verdictOf(target: Side, control: Side): { readonly verdict: Verdict; readonly why?: string } {
  if (target.pierced === true) return { verdict: "뚫림" };
  const missing = lack(target);
  if (missing !== null) return { verdict: "모름", why: `대상: ${missing}` };
  const loose = lack(control) ?? (control.pierced === true ? null : "뚫리지 않음");
  return loose === null ? { verdict: "막힘" } : { verdict: "모름", why: `대조군: ${loose}` };
}

// 값이 없으면 견주지 않는다. 빠진 칸을 바로 견주면 undefined !== ""가 참이 된다.
export const is = (value: string | null | undefined, test: (value: string) => boolean): boolean | undefined => (value === null || value === undefined ? undefined : test(value));
// 하나라도 봤으면 참이고, 보지 못한 것이 섞이면 아니라고 하지 않는다.
export const some = (...seen: readonly (boolean | undefined)[]): boolean | undefined => (seen.includes(true) ? true : seen.includes(undefined) ? undefined : false);
