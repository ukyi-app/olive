// 진단의 결과에서 30일 남길 메모를 만든다. 파일, 장부, 시계는 쓰지 않는다. 규칙은 memos.md다.
//
// 원문(관리자의 말, 스레드의 글)은 7일이 지나거나 잊으면 사라져야 하는데 메모는 더 오래 남는다. 그래서 원문이 옮겨질 수 있는 칸은 싣지 않는다.
// 감독은 원문을 갖고 있지 않다. 진단 모델이 본 부탁의 글은 저장한 질문 하나뿐이라, 모델이 쓴 줄은 그 질문과 견준다.
import type { Result } from "../../contract/v1/index.ts";
import { failureOf } from "../../diagnosis/failure.ts";
import { MEMO_LABELS } from "../../diagnosis/memo.ts";
import { WITHHELD_SUMMARY } from "../scheduler/result-release.ts";

// 요약이 질문과 겹칠 때 그 자리에 싣는 글.
export const QUOTED_SUMMARY = "요약에 부탁한 말과 같은 글이 있어 담지 않음";

// 싣는 줄의 이름표. 목록 밖의 줄은 싣지 않는다: 진단이 줄의 종류를 늘려도 원문이 옮겨질 수 있는 줄이 저절로 남지 않게.
// "본 곳"은 모델이 쓴 조회문이라 뺀다. 조회문에는 부탁한 말의 낱말이 그대로 들어간다.
const STATED = [MEMO_LABELS.observed, MEMO_LABELS.guess, MEMO_LABELS.next];
const LABELS = [...STATED, MEMO_LABELS.unseen, "멈춘 까닭", "한계"];
const labelOf = (text: string) => LABELS.find((label) => text.startsWith(`${label}: `));
// 이 줄의 뒤에는 조회문이 이어진다. 못 본 것이 있었다는 사실은 남긴다: 빠지면 다 본 것으로 읽힌다.
const PARTLY_SEEN = new RegExp(`^${MEMO_LABELS.unseen}: 조회 \\d+번은 답의 일부만 봤다`);

// 이어진 낱말이 이만큼 같으면 옮겨 적은 것으로 본다.
const QUOTE_WORDS = 4;
const wordsOf = (text: string): string[] => text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+(?:[-._/:@][\p{L}\p{N}]+)*/gu) ?? [];
const chain = (words: readonly string[]) => ` ${words.join(" ")} `;

// 언제인지만 말하는 낱말(날짜, 시각, 바로 뒤의 시간대)의 자리. 뒤에 붙은 조사는 함께 본다.
const WHEN = /^(?:(?:\d{4}-)?(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:t[\d:.]+z?)?|(?:[01]?\d|2[0-4]):[0-5]\d(?::[0-5]\d(?:\.\d+)?z?)?)[가-힣]*$/;
const ZONES = [[/^한국$/, /^시간[가-힣]*$/], [/^(?:한국시간|utc|kst)[가-힣]*$/]];
function timesIn(words: readonly string[]): ReadonlySet<number> {
  const times = new Set<number>();
  for (const [at, word] of words.entries()) {
    if (!WHEN.test(word)) continue;
    const zone = ZONES.find((parts) => parts.every((part, next) => part.test(words[at + 1 + next] ?? ""))) ?? [];
    for (let next = 0; next <= zone.length; next += 1) times.add(at + next);
  }
  return times;
}

// 글에 질문이 옮겨져 있는가. 짧은 문장은 두 낱말부터 통째로 든 것만 본다. 낱말 하나는 보지 않는다: 자원의 이름은 진단에도 질문에도 나온다.
// 때도 그렇다: 언제를 물은 질문의 답은 같은 때를 적는다. 그래서 때를 뺀 낱말이 둘은 들 때까지 늘려 견준다.
function quoteFinder(question: string): (text: string) => boolean {
  const quotes = new Set<string>();
  const all = wordsOf(question);
  const times = timesIn(all);
  for (const start of all.keys()) {
    let said = 0;
    for (let end = start; end < all.length; end += 1) {
      if (!times.has(end)) said += 1;
      if (end - start + 1 < QUOTE_WORDS || said < 2) continue;
      quotes.add(chain(all.slice(start, end + 1)));
      break;
    }
  }
  for (const sentence of question.split(/\n|[.!?。]\s/)) {
    const words = wordsOf(sentence);
    if (words.length < QUOTE_WORDS && words.length - timesIn(words).size >= 2) quotes.add(chain(words));
  }
  return (text) => {
    const words = chain(wordsOf(text));
    return [...quotes].some((quote) => words.includes(quote));
  };
}

// not_completed: 실패했거나 진단이 아니다. withheld: 비밀 검사가 글 전체를 막았다. quoted: 질문과 겹치는 줄을 빼니 진단의 말이 남지 않았다.
export type MemoSkip = "not_completed" | "withheld" | "quoted";

// result는 비밀 검사(releaseResult)를 지난 것이어야 한다.
export function memoOf(result: Result, question: string): { readonly memo: Result } | { readonly skip: MemoSkip } {
  if (result.role !== "diagnosis" || result.outcome !== "completed" || failureOf(result) !== null) return { skip: "not_completed" };
  if (result.summary === WITHHELD_SUMMARY) return { skip: "withheld" };
  const quoted = quoteFinder(question);
  const items = result.items.flatMap(({ kind, text }) => {
    const label = labelOf(text);
    if (label === undefined) return [];
    const kept = PARTLY_SEEN.exec(text)?.[0] ?? text;
    return quoted(kept) ? [] : [{ kind, text: kept }];
  });
  const hidden = quoted(result.summary);
  if (hidden && !items.some(({ text }) => STATED.some((label) => label === labelOf(text)))) return { skip: "quoted" };
  // 참조(refs)는 싣지 않는다: 원문의 자리를 가리킬 수 있다.
  return { memo: { role: result.role, outcome: result.outcome, summary: hidden ? QUOTED_SUMMARY : result.summary, items, refs: [] } };
}
