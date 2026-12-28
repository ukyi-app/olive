// 진단의 결과에서 30일 남길 메모를 만든다. 파일, 장부, 시계는 쓰지 않는다. 규칙은 memos.md다.
//
// 원문(관리자의 말, 스레드의 글)은 7일이 지나거나 잊으면 사라져야 하는데 메모는 더 오래 남는다. 그래서 원문의 낱말이나 자리를 그대로 담는 칸(조회문, 참조)은
// 싣지 않는다. 모델이 쓴 문장은 고르지 않는다: 부탁한 말이 옮겨져 있을 수 있지만, 관찰도 부탁과 같은 시각과 이름을 적어 글만 보고는 가를 수 없다.
// 잊음과 취소는 글을 보지 않고 색인이 메모를 통째로 닫는다.
import type { Result } from "../../contract/v1/index.ts";
import { failureOf } from "../../diagnosis/failure.ts";
import { MEMO_LABELS } from "../../diagnosis/memo.ts";
import { WITHHELD_SUMMARY } from "../scheduler/result-release.ts";

// 싣는 줄의 이름표. 목록 밖의 줄은 싣지 않는다: 진단이 줄의 종류를 늘려도 원문이 옮겨질 수 있는 줄이 저절로 남지 않게.
// "본 곳"은 모델이 쓴 조회문이라 뺀다. 조회문에는 부탁한 말의 낱말이 그대로 들어간다.
const LABELS = [MEMO_LABELS.observed, MEMO_LABELS.guess, MEMO_LABELS.next, MEMO_LABELS.unseen, "멈춘 까닭", "한계"];
// 이 줄의 뒤에는 조회문이 이어진다. 못 본 것이 있었다는 사실은 남긴다: 빠지면 다 본 것으로 읽힌다.
const PARTLY_SEEN = new RegExp(`^${MEMO_LABELS.unseen}: 조회 \\d+번은 답의 일부만 봤다`);

// not_completed: 실패했거나 진단이 아니다. withheld: 비밀 검사가 글 전체를 막았다.
export type MemoSkip = "not_completed" | "withheld";

// result는 비밀 검사(releaseResult)를 지난 것이어야 한다.
export function memoOf(result: Result): { readonly memo: Result } | { readonly skip: MemoSkip } {
  if (result.role !== "diagnosis" || result.outcome !== "completed" || failureOf(result) !== null) return { skip: "not_completed" };
  if (result.summary === WITHHELD_SUMMARY) return { skip: "withheld" };
  const items = result.items.flatMap(({ kind, text }) => (LABELS.some((label) => text.startsWith(`${label}: `)) ? [{ kind, text: PARTLY_SEEN.exec(text)?.[0] ?? text }] : []));
  // 참조(refs)는 싣지 않는다: 원문의 자리를 가리킬 수 있다.
  return { memo: { role: result.role, outcome: result.outcome, summary: result.summary, items, refs: [] } };
}
