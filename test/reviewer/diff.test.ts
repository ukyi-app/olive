import { expect, test } from "bun:test";
import { CONTEXT_LINES, diffLines, type Hunk } from "../../src/reviewer/diff.ts";

const ALL = Number.MAX_SAFE_INTEGER;
const lines = (...texts: string[]) => texts.map((text) => `${text}\n`).join("");
const show = (hunks: readonly Hunk[] | null) => hunks?.map((hunk) => hunk.map((line) => `${line.old ?? "+"} ${line.new ?? "-"} ${line.text.trimEnd()}`));
const split = (text: string) => text.split(/(?<=\n)/).filter((line) => line !== "");

// 덩어리만으로 앞뒤를 다시 만든다. 덩어리 밖의 줄은 두 글에서 같아야 한다.
function rebuild(before: string, hunks: readonly Hunk[]): string {
  const old = split(before);
  const out: string[] = [];
  let taken = 0;
  for (const line of hunks.flat()) {
    if (line.old !== null) {
      while (taken < line.old - 1) out.push(old[taken++]!);
      expect(old[taken++]).toBe(line.text);
    }
    if (line.new === null) continue;
    out.push(line.text);
    expect(out.length).toBe(line.new);
  }
  return [...out, ...old.slice(taken)].join("");
}
const changedIn = (hunks: readonly Hunk[]) => hunks.flat().filter((line) => line.old === null || line.new === null).length;

function fewestEdits(a: readonly string[], b: readonly string[]): number {
  let row = b.map((_, at) => at + 1);
  row.unshift(0);
  for (const [i, line] of a.entries()) {
    const next = [i + 1];
    for (const [j, other] of b.entries()) next.push(line === other ? row[j]! : 1 + Math.min(row[j + 1]!, next[j]!));
    row = next;
  }
  return row.at(-1)!;
}

test("reviewer 차이: 바뀐 줄과 둘레 세 줄만 번호와 함께 낸다", () => {
  const before = lines("1", "2", "3", "4", "5", "6", "7", "8", "9");
  expect(show(diffLines(before, before.replace("5\n", "다섯\n더\n"), ALL))).toEqual([["2 2 2", "3 3 3", "4 4 4", "5 - 5", "+ 5 다섯", "+ 6 더", "6 7 6", "7 8 7", "8 9 8"]]);
  expect(diffLines(before, before, ALL)).toEqual([]);
  expect(diffLines("", "", ALL)).toEqual([]);
  expect(show(diffLines("", "a\n", ALL))).toEqual([["+ 1 a"]]);
  expect(show(diffLines("a\n", "", ALL))).toEqual([["1 - a"]]);
  // 끝 개행만 다른 줄도 바뀐 줄이다.
  expect(show(diffLines("a\n", "a", ALL))).toEqual([["1 - a", "+ 1 a"]]);
});

test("reviewer 차이: 가까운 두 자리는 한 덩어리이고, 둘레가 겹치지 않으면 두 덩어리다", () => {
  const between = (count: number) => {
    const middle = Array.from({ length: count }, (_, at) => `가운데 ${at}`);
    return diffLines(lines("a", ...middle, "b"), lines("A", ...middle, "B"), ALL)!;
  };
  expect(between(2 * CONTEXT_LINES)).toHaveLength(1);
  expect(between(2 * CONTEXT_LINES + 1).map((hunk) => hunk.length)).toEqual([2 + CONTEXT_LINES, 2 + CONTEXT_LINES]);
});

test("reviewer 차이: 무작위로 고친 글을 다시 만들 수 있고, 지우고 더한 줄이 가장 적다", () => {
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  for (let round = 0; round < 2_000; round++) {
    const text = () => Array.from({ length: random(14) }, () => "abcd"[random(4)]!).join("\n") + (random(2) === 0 ? "\n" : "");
    const [before, after] = [text(), text()];
    const hunks = diffLines(before, after, ALL)!;
    expect(rebuild(before, hunks)).toBe(after);
    expect(changedIn(hunks)).toBe(fewestEdits(split(before), split(after)));
  }
});

test("reviewer 차이: 아주 많이 고친 글은 통째로 바꾼 것으로 내고, 상한을 넘으면 내지 않는다", () => {
  const numbered = (count: number, edit: (at: number) => string) => lines("머리", ...Array.from({ length: count }, (_, at) => edit(at)), "꼬리");
  const before = numbered(1_200, (at) => `${at}`);
  const after = numbered(1_200, (at) => (at % 2 === 0 ? `새 ${at}` : `${at}`));
  const hunks = diffLines(before, after, ALL)!;
  expect(rebuild(before, hunks)).toBe(after);
  // 맞추면 1,200줄이다. 맞추지 않으므로 처음 고친 줄부터 끝에서 두 번째 줄까지가 두 번 나온다.
  expect(changedIn(hunks)).toBe(2 * 1_199);
  expect(diffLines(before, after, 2 * 1_199)).not.toBeNull();
  expect(diffLines(before, after, 2 * 1_199 - 1)).toBeNull();
});
