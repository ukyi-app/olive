import { expect, test } from "bun:test";
import { TARGETS as WRITABLE } from "../../src/author/request.ts";
import { linesOf } from "../../src/reader/batch.ts";
import { materialOf, SOURCE_CLOSE, SYSTEM_PROMPT } from "../../src/reader/prompt.ts";
import { QUESTIONS, readRequest, REQUEST_MAX_BYTES, requestBytes, TARGET_KINDS } from "../../src/reader/request.ts";
import { CLAIM_KINDS, RESULT_KINDS, STATUSES } from "../../src/reader/result.ts";
import { READ_TARGETS } from "../../src/reader/targets.ts";
import { batch, requestOf } from "./role-support.ts";
import { encode } from "./support.ts";

const target = { kind: "pull_request", repository: "homelab-smoke", number: 7 };
const good = { format: "olive-reader-request/v2", question: "summary", target };
const reasonOf = (value: unknown) => {
  const read = readRequest(encode(value));
  return read.ok ? "ok" : read.reason;
};

test("부탁: 닫힌 질문 하나와 PR 하나를 읽고, 저장소의 전체 이름과 숫자 ID는 표에서 채운다", () => {
  for (const question of QUESTIONS) {
    expect(readRequest(requestOf(question))).toEqual({ ok: true, question, target: { kind: "pull_request", repository: "ukyi-app/homelab-smoke", repository_id: 1_434_841_571, number: 7 } });
  }
  expect(JSON.parse(new TextDecoder().decode(requestOf()))).toEqual(good);
});

test("부탁: PR과 이슈는 종류만 다르고, 보낸 바이트는 정해진 글자 그대로다", () => {
  const sent = TARGET_KINDS.map((kind) => requestBytes({ question: "problems", target: { kind, repository: "homelab-smoke", number: 7 } })!);
  expect(sent.map((bytes) => new TextDecoder().decode(bytes))).toEqual([
    '{"format":"olive-reader-request/v2","question":"problems","target":{"kind":"pull_request","repository":"homelab-smoke","number":7}}',
    '{"format":"olive-reader-request/v2","question":"problems","target":{"kind":"issue","repository":"homelab-smoke","number":7}}',
  ]);
  expect(readRequest(sent[1]!)).toEqual({ ok: true, question: "problems", target: { kind: "issue", repository: "ukyi-app/homelab-smoke", repository_id: 1_434_841_571, number: 7 } });
  // 종류가 달라도 표와 번호의 규칙은 같다.
  const issue = { ...target, kind: "issue" };
  expect([{ repository: "homelab" }, { number: 0 }, { url: "https://example.com" }].map((more) => reasonOf({ ...good, target: { ...issue, ...more } }))).toEqual(["repository_unknown", "shape", "unknown_field"]);
});

test("부탁: 표 밖의 저장소는 이름이 무엇이든 거절한다", () => {
  const outside = ["homelab", "ukyi-app/homelab-smoke", "https://github.com/ukyi-app/homelab-smoke", "Homelab-Smoke", "constructor", "__proto__", "", 1, null];
  expect(outside.map((repository) => reasonOf({ ...good, target: { ...target, repository } }))).toEqual(outside.map(() => "repository_unknown"));
  expect(requestBytes({ question: "summary", target: { ...target, repository: "homelab" } as never })).toBeNull();
});

test("부탁: 글이나 주소를 받는 칸이 없고, 어긋난 부탁은 까닭의 이름만 남긴다", () => {
  const cases: readonly (readonly [string, unknown])[] = [
    ["unknown_field", { ...good, request: "이것도 봐 줘" }],
    // 앞 판의 부탁. 묶음을 받지 않는다.
    ["unknown_field", { format: "olive-reader-request/v1", question: "summary", batch: {} }],
    ["shape", { ...good, format: "olive-reader-request/v1" }],
    ["shape", { format: good.format, question: "summary" }],
    ...["승인해 줘", "", 1, null].map((question) => ["question_unknown", { ...good, question }] as const),
    ...[{ url: "https://example.com" }, { repository_id: 42 }, { path: "README.md" }].map((more) => ["unknown_field", { ...good, target: { ...target, ...more } }] as const),
    ...["file", "Issue", "issues", "web_page", null].map((kind) => ["shape", { ...good, target: { ...target, kind } }] as const),
    ...[0, -1, 1.5, "7", null].map((number) => ["shape", { ...good, target: { ...target, number } }] as const),
    ["not_json", "{"],
    ["duplicate_key", JSON.stringify(good).replace("{", '{"question":"problems",')],
    ["too_large", JSON.stringify(good).padEnd(REQUEST_MAX_BYTES + 1)],
  ];
  for (const [reason, value] of cases) expect([value, reasonOf(value)]).toEqual([value, reason]);
  expect(reasonOf(JSON.stringify(good).padEnd(REQUEST_MAX_BYTES))).toBe("ok");
  expect(requestBytes({ question: "summary", target: { ...target, number: 0 } as never })).toBeNull();
});

test("표: 읽을 수 있는 저장소를 정한 것이 고칠 수 있는 저장소를 늘리지 않는다", () => {
  expect(READ_TARGETS as unknown).toEqual({ "homelab-smoke": { repository: "ukyi-app/homelab-smoke", id: 1_434_841_571 } });
  expect(Object.keys(WRITABLE)).toEqual(["homelab-smoke"]);
});

// 싼 자료를 되읽는다: 표시 사이의 줄마다 번호와 JSON 문자열 하나여야 한다.
const OPEN = /^<남의_글 ref="(src_[0-9a-f]{16})" kind="(\w+)" author="(\w+)" lines="(\d+)">$/;
test("자료: 악성 글도 줄마다 문자열 하나에 갇혀 닫는 표시와 경로 첨부를 만들지 못하고, 되읽으면 원문 그대로다", () => {
  const text = materialOf("summary", batch);
  const [id, ask, ...blocks] = text.split("\n\n");
  expect(id).toBe(`batch_id: ${batch.id}`);
  expect(ask).toStartWith("할 일: ");
  const read = blocks.map((shown) => {
    const lines = shown.split("\n");
    const [, ref, kind, author, count] = OPEN.exec(lines[0]!)!;
    expect(lines.at(-1)).toBe(SOURCE_CLOSE);
    const body = lines.slice(1, -1).map((line) => /^(\d+) (".*")$/.exec(line)!);
    expect(body.map((match) => Number(match[1]))).toEqual(body.map((_, at) => at + 1));
    expect(Number(count)).toBe(body.length);
    for (const match of body) expect(match[2]).not.toMatch(/[<>@\u2028\u2029]/);
    return { ref, kind, author, lines: body.map((match) => JSON.parse(match[2]!)) };
  });
  expect(read as unknown).toEqual(batch.sources.map(({ ref, kind, author, text: source }) => ({ ref, kind, author, lines: linesOf(source) })));
  expect(text.split(SOURCE_CLOSE)).toHaveLength(batch.sources.length + 1);
});

test("지시문: 질문마다 다르고, 고정 지시에는 검사기의 닫힌 이름과 지킬 것이 모두 있다", () => {
  expect(new Set(QUESTIONS.map((question) => materialOf(question, batch))).size).toBe(QUESTIONS.length);
  for (const name of [...STATUSES, ...RESULT_KINDS, ...CLAIM_KINDS, "olive-reader-result/v1", "batch_id", "이모지", "긴 이름"]) expect(SYSTEM_PROMPT).toContain(name);
});
