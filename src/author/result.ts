// 작성 실행의 끝을 계약 v1의 결과로 적는다. 항목의 이름표는 닫힌 목록이고, 모델의 글은 되묻기와 못 한 까닭에만 실린다. 이름표의 뜻은 author.md에 있다.
// 묶음의 참조는 적지 않는다: 참조는 실행기가 묶음의 바이트에서 만들고, 역할이 적은 참조가 있으면 결과 전체를 실패로 바꾼다.
import { limits as contract, type Result } from "../contract/v1/index.ts";
import { scanText, withoutInvisible } from "../secret-scan/scan.ts";
import type { Skipped } from "./collect.ts";

export type Stage = "request" | "source" | "author" | "processes" | "collect" | "verify" | "output";

export interface Ending {
  readonly outcome: Result["outcome"];
  readonly stage: Stage;
  // 통과하면 null이다.
  readonly reason: string | null;
  // 모델이 지은 이름은 넣지 않는다.
  readonly path?: string | null;
  // 묶음의 entries에서 몇 번째 파일인지. 1부터 센다.
  readonly file?: number | null;
  // 걸린 보호 목록의 글자.
  readonly rule?: string | null;
  // 파일 시스템의 오류 코드, HTTP 상태, 비밀의 종류, 사용 한도가 풀리는 시각(unix 초. 사람이 읽을 글은 why에 함께 싣는다).
  readonly code?: string | null;
  // 관리자에게 그대로 전할 한 줄. 코드가 정한 글만 넣는다: 모델의 글은 words다.
  readonly why?: string;
  // 되물은 글과 선택지, 또는 못 한 까닭. 모델이 쓴 글이고 아무 검사도 지나지 않았다.
  readonly words?: readonly string[];
  readonly skipped?: Skipped;
  readonly receipt?: Uint8Array;
  readonly logWithheld?: boolean;
  // 실패한 뒤의 정리까지 실패했을 때 그 까닭.
  readonly cleanup?: string;
}

const WITHHELD = "withheld";
const RECEIPT = /^receipt (\d+)\/(\d+): /;
const LABEL_CHARS = 20;

// 계약의 글 칸이 받지 않는 글자는 빈칸으로 바꾼다. 하나라도 남으면 결과 전체가 거절된다.
const flat = (text: string, max: number = contract.RESULT_ITEM_MAX_CHARS - LABEL_CHARS): string => {
  const chars = [...text.toWellFormed().replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").trim()];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
};

// 모델의 글을 결과에 싣는 모습. 이것이 같은 두 선택지는 고를 수 없고, 비면 질문이 아니다.
export const visible = (text: string): string => flat(withoutInvisible(text));

const summaryOf = ({ outcome, stage, reason }: Ending): string => {
  if (reason === null) return "변경을 만들었고 검증 명령이 통과했다. 변경 묶음 하나를 냈다.";
  if (reason === "no_changes") return "바뀐 파일이 없다. 변경 묶음을 내지 않았다.";
  if (outcome === "needs_input") return "작성 모델이 되물었다. 변경 묶음을 내지 않았다.";
  return `${stage} 단계에서 멈췄다(${reason}). 변경 묶음을 내지 않았다.`;
};

// forbidden은 결과의 어디에도 있으면 안 되는 값(이 역할의 자격)이다.
export function resultOf(ending: Ending, forbidden: readonly string[]): Result {
  const clean = (text: string) => scanText(text).verdict === "clean" && !forbidden.some((secret) => text.includes(secret) || withoutInvisible(text).includes(secret));
  const { outcome, stage, reason, path = null, file = null, rule = null, code = null, why, words = [], skipped, receipt, logWithheld = false, cleanup } = ending;
  const items: Result["items"] = [];
  const add = (label: string, text: string, kind: Result["items"][number]["kind"] = "finding") => void items.push({ kind, text: `${label}: ${text}` });
  add("stage", stage);
  if (reason !== null) add("reason", reason);
  if (path !== null) add("path", clean(path) ? flat(path) : WITHHELD);
  if (file !== null) add("file", String(file));
  if (rule !== null) add("rule", rule);
  if (code !== null) add("code", code);
  if (why !== undefined) add("why", why);
  if (cleanup !== undefined) add("cleanup", cleanup);
  if (receipt !== undefined) {
    const text = Buffer.from(receipt).toString("utf8");
    const size = contract.RESULT_ITEM_MAX_CHARS - LABEL_CHARS;
    const count = Math.ceil(text.length / size);
    for (let at = 0; at < count; at++) add(`receipt ${at + 1}/${count}`, text.slice(at * size, (at + 1) * size));
  }
  if (logWithheld) add("log", WITHHELD);
  if (skipped !== undefined && skipped.sandbox_traces.length > 0) add("sandbox_traces", flat(skipped.sandbox_traces.join(" ")));
  if (skipped !== undefined && skipped.empty_folders > 0) add("empty_folders", String(skipped.empty_folders));
  // 하나씩 깨끗한 글도 이으면 비밀의 꼴이 될 수 있어 이어서 본다.
  // 원문과 실을 글을 모두 본다: 실을 글은 잘려서 비밀의 앞부분만 남을 수 있고, 원문은 줄을 나누는 글자가 비밀의 꼴을 끊을 수 있다.
  const shown = words.map(visible);
  const kind = outcome === "needs_input" ? "question" : "risk";
  if (![words, shown].every((texts) => clean(texts.join("\n")))) add("model", WITHHELD, kind);
  else for (const word of shown) if (word !== "") add("model", word, kind);
  return { role: "code_author", outcome, summary: summaryOf(ending), items, refs: [] };
}

// 결과에 실린 영수증의 바이트. 없거나 조각이 모자라면 null이다. 맞는 영수증인지는 readReceipt가 본다.
export function receiptIn({ items }: Result): Uint8Array | null {
  const parts = items.flatMap(({ text }) => {
    const found = RECEIPT.exec(text);
    return found === null ? [] : [{ at: Number(found[1]), of: Number(found[2]), text: text.slice(found[0].length) }];
  });
  if (parts.length === 0 || parts.some(({ at, of }, index) => at !== index + 1 || of !== parts.length)) return null;
  return new Uint8Array(Buffer.from(parts.map(({ text }) => text).join("")));
}
