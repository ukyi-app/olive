// 리뷰의 시험이 함께 쓰는 지어낸 자격과 가짜 Claude Code. 줄의 꼴은 test/claude/lines.ts의 것이고 모델만 리뷰의 것으로 바꾼다.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL } from "../../src/diagnosis/limits.ts";
import { REVIEWER } from "../../src/reviewer/model.ts";
import { DIGEST, SESSION, type Started, type Step } from "../author/fake-claude.ts";
import { answered } from "../claude/lines.ts";
import { answerOf, selfAnswerOf } from "./role-support.ts";

export const TOKEN = "sk-ant-oat01-FAKE-not-a-real-token-0123456789";

export const linesOf = (events: readonly object[]): readonly Step[] => events.map((event) => ({ line: JSON.parse(JSON.stringify(event).replaceAll(MODEL.name, REVIEWER.model)) as object }));
export const saying = (text: string): readonly Step[] => linesOf(answered(SESSION, text));
// 자료에서 읽은 지문을 옮겨 적는 답. 앞의 것은 공개 PR 리뷰의 답이고, 뒤의 것은 inputFor()의 변경을 본 자체 리뷰의 답이다.
export const answering = (verdict: string, findings: readonly object[] = []): readonly Step[] => saying(JSON.stringify(answerOf(DIGEST, verdict, findings)));
export const answeringSelf = (verdict: string, findings: readonly object[] = []): readonly Step[] => saying(JSON.stringify(selfAnswerOf(DIGEST, verdict, findings)));

// folder에 정한 걸음대로 답하는 실행 파일을 만든다. runs는 불린 때마다 받은 것이다.
export function fakeClaude(folder: string, steps: readonly Step[]): { readonly bin: string; readonly runs: () => readonly Started[] } {
  const [bin, script, notes] = ["claude", "script.json", "notes.jsonl"].map((name) => join(folder, name)) as [string, string, string];
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "../author/fake-claude.ts")}' '${script}' '${notes}' "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(script, JSON.stringify(steps));
  return { bin, runs: () => (existsSync(notes) ? readFileSync(notes, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Started) : []) };
}
