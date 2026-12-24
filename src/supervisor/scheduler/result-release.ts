// 결과의 본문에서 비밀을 가린다: 꼴 확인 → 비밀 검사 → 자르기. 보관하기 전(storeScanned)과 본체에 내주기 전(releaseResult)에 같은 검사를 한다.
// 내줄 때 다시 보는 것은 검사 규칙이 보관한 뒤에 늘 수 있어서다.
// 결과는 작업자가 쓴 글이고 남이 쓴 로그를 옮긴 글이 들 수 있어, 비밀 검사(src/secret-scan/scan.ts)를 지난 글만 나간다.
// 자르기는 검사 뒤에만 한다. 먼저 자르면 자격의 앞 조각만 남아 꼴로 찾는 검사가 놓친다.
import { limits, type Result } from "../../contract/v1/index.ts";
import { scanText, type ScanResult, withoutInvisible } from "../../secret-scan/scan.ts";
import { type ResultBackend, resultBody, type StoreAnswer, type StoreInput, storeResult } from "./result-store.ts";
import { publicResult, RESULT_REF } from "./tools.ts";

// 가릴 자리를 짚지 못한 결과의 요약 자리에 싣는 글. 항목과 참조는 비운다.
export const WITHHELD_SUMMARY = "비밀로 보이는 글이 있어 내주지 않음";
// 잘린 글의 끝에 붙는 표시. 요약에 붙었으면 요약이 잘렸거나 뒤의 항목·참조가 빠진 것이다.
export const CUT_MARK = "…[뒤가 잘림]";

export type ReleaseAnswer =
  | { readonly status: "ok"; readonly result: Result }
  // 본문이 계약 v1의 결과 꼴이 아니다.
  | { readonly status: "corrupt" }
  // 검사하지 못했다. 원문도 까닭의 글도 싣지 않는다.
  | { readonly status: "unknown" };

export function releaseResult(body: Uint8Array, scan: (text: string) => ScanResult = scanText): ReleaseAnswer {
  const parsed = parse(body);
  if (parsed === null) return { status: "corrupt" };
  try {
    return { status: "ok", result: masked(parsed, scan) };
  } catch {
    return { status: "unknown" };
  }
}

// 보고받은 결과를 비밀 검사에 거친 뒤에만 보관한다. 걸리지 않으면 보고한 바이트 그대로, 걸리면 가린 글이나 안내 글만 백엔드에 닿는다.
// 검사하지 못하면 백엔드를 부르지 않고 unknown이다: 부르는 쪽이 ACK하지 않아 실행기가 다시 보낸다.
export function storeScanned(backend: ResultBackend, input: Omit<StoreInput, "masked">, scan: (text: string) => ScanResult = scanText): StoreAnswer {
  const released = releaseResult(input.body, scan);
  if (released.status === "unknown") return { status: "unknown" };
  if (released.status === "corrupt") return { status: "rejected", reason: "invalid_input" };
  const body = resultBody(released.result);
  return storeResult(backend, Buffer.compare(body, input.body) === 0 ? input : { ...input, masked: body });
}

function parse(body: Uint8Array): Result | null {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as Result;
    const checked = publicResult(value);
    return checked === null ? null : { role: value.role, ...checked };
  } catch {
    return null;
  }
}

function masked(result: Result, scan: (text: string) => ScanResult): Result {
  let blocked = false;
  const clean = (text: string): string => {
    const answer = scan(text);
    if (answer.verdict !== "blocked") return answer.text;
    blocked = true;
    return "";
  };
  const summary = clean(result.summary);
  const items = result.items.map(({ kind, text }) => ({ kind, text: clean(text) }));
  const refs = result.refs.map(({ kind, ref, digest }) => ({ kind, ref: clean(ref), digest }));
  // 칸을 넘는 자격은 가릴 자리를 짚을 수 없어 전체를 막는다. 가리기 전의 칸을 이어서 본다: 가린 칸을 이으면 개인 키의 머리 줄이 표시로 바뀌어, 뒤 칸의 본문이 키라는 근거가 없다.
  // 이어서 가린 글이 칸마다 가린 글과 같으면 자격은 모두 한 칸 안에 있고, 이은 글에 남은 비밀 꼴도 없다.
  const whole = scan(joined(result));
  const apart = joined({ summary, items, refs });
  if (blocked || whole.verdict === "blocked" || withoutInvisible(whole.text) !== withoutInvisible(apart)) return { role: result.role, outcome: result.outcome, summary: WITHHELD_SUMMARY, items: [], refs: [] };
  return fit({ role: result.role, outcome: result.outcome, summary, items, refs });
}

const joined = ({ summary, items, refs }: Pick<Result, "summary" | "items" | "refs">): string => [summary, ...items.map(({ text }) => text), ...refs.map(({ ref }) => ref)].join("\n");

// 가린 표시가 원래 값보다 길면 계약의 상한을 넘을 수 있다. 넘은 결과는 처리기가 꼴이 틀린 것으로 버리므로 여기서 상한에 맞춘다.
// 참조는 자르지 않고 뺀다: 앞부분만 남은 참조는 다른 곳을 가리킨다.
function fit(result: Result): Result {
  const items = result.items.map(({ kind, text }) => ({ kind, text: cut(text, limits.RESULT_ITEM_MAX_CHARS) }));
  const refs = result.refs.filter(({ ref }) => RESULT_REF.test(ref));
  let dropped = refs.length < result.refs.length;
  const build = (): Result => ({ ...result, summary: cut(result.summary, limits.RESULT_SUMMARY_MAX_CHARS, dropped), items, refs });
  let out = build();
  while (resultBody(out).length > limits.RESULT_MAX_BYTES && (refs.pop() ?? items.pop()) !== undefined) {
    dropped = true;
    out = build();
  }
  return out;
}

// 글자(코드 포인트) 수로 자른다. 계약의 상한이 그 단위이고, 코드 단위로 자르면 짝 없는 서로게이트가 남는다.
function cut(text: string, max: number, mark = false): string {
  const chars = [...text];
  if (chars.length <= max && !mark) return text;
  return chars.slice(0, max - [...CUT_MARK].length).join("") + CUT_MARK;
}
