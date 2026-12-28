// 턴이 실패했거나 넣지 않은 말에 제어와 연결기가 낼 수 있는 고정 글 전부. 이름이 NOTICE나 NOTICES로 끝나는 export에서 모으므로 새 글을 더하면 저절로 든다.
import * as input from "../../src/session/input.ts";
import * as report from "../../src/session/turn-report.ts";

const lists = Object.entries({ ...report, ...input } as Record<string, unknown>).filter(([name]) => /NOTICES?$/.test(name));
const textsOf = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as Record<string, string>));

// LEFT_NOTICES는 혼자 나가지 않고 FAILURE_NOTICES의 글에 붙는다.
export const FIXED_NOTICES: readonly string[] = [
  ...lists.filter(([, value]) => value !== report.LEFT_NOTICES).flatMap(([, value]) => textsOf(value)),
  ...Object.values(report.FAILURE_NOTICES).flatMap((notice) => Object.values(report.LEFT_NOTICES).map((left) => `${notice} ${left}`)),
];
