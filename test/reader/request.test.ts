import { expect, test } from "bun:test";
import { linesOf } from "../../src/reader/batch.ts";
import { materialOf, SOURCE_CLOSE, SYSTEM_PROMPT } from "../../src/reader/prompt.ts";
import { QUESTIONS, readRequest, REQUEST_MAX_BYTES, requestBytes } from "../../src/reader/request.ts";
import { CLAIM_KINDS, RESULT_KINDS, STATUSES } from "../../src/reader/result.ts";
import { batch, requestOf } from "./role-support.ts";
import { batchOf, encode } from "./support.ts";

const good = { format: "olive-reader-request/v1", question: "summary", batch };
const reasonOf = (value: unknown) => {
  const read = readRequest(encode(value));
  return read.ok ? "ok" : read.reason;
};

test("부탁: 닫힌 질문 하나와 묶음 하나를 읽는다", () => {
  for (const question of QUESTIONS) expect(readRequest(requestOf(question))).toEqual({ ok: true, question, batch });
});

test("부탁: 글을 받는 칸이 없고, 어긋난 부탁은 까닭의 이름만 남긴다", () => {
  expect(reasonOf({ ...good, request: "이것도 봐 줘" })).toBe("unknown_field");
  expect(["승인해 줘", "", 1, null].map((question) => reasonOf({ ...good, question }))).toEqual(Array(4).fill("question_unknown"));
  expect(reasonOf({ ...good, format: "olive-reader-request/v2" })).toBe("shape");
  expect(reasonOf({ format: good.format, question: "summary" })).toBe("shape");
  expect(reasonOf("{")).toBe("not_json");
  expect(reasonOf(JSON.stringify(good).replace("{", '{"question":"problems",'))).toBe("duplicate_key");
});

test("부탁: 묶음의 까닭은 batch_를 붙여 부탁의 까닭과 가른다", () => {
  const [first, ...rest] = batch.sources;
  expect(reasonOf({ ...good, batch: { ...batch, sources: [{ ...first!, text: "바꾼 글" }, ...rest] } })).toBe("batch_hash_mismatch");
  expect(reasonOf({ ...good, batch: { ...batch, approved: true } })).toBe("batch_unknown_field");
  expect(reasonOf({ ...good, batch: { ...batch, sources: [] } })).toBe("batch_source_count");
});

test("부탁: 바이트의 상한은 묶음까지 합친 것이다", () => {
  const filled = (extra: number) => batchOf(["a".repeat(REQUEST_MAX_BYTES - requestBytes({ question: "summary", batch: batchOf(["a"]) })!.length + 1 + extra)]);
  expect(requestBytes({ question: "summary", batch: filled(0) })!.length).toBe(REQUEST_MAX_BYTES);
  expect(reasonOf({ ...good, batch: filled(0) })).toBe("ok");
  expect(requestBytes({ question: "summary", batch: filled(1) })).toBeNull();
  expect(reasonOf({ ...good, batch: filled(1) })).toBe("too_large");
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
