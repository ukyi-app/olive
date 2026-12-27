import { expect, test } from "bun:test";
import { SHA256, UUID } from "../../src/contract/v1/schema.ts";
import { BATCH_MAX_BYTES, type CollectedSource, linesOf, makeBatch, readBatch } from "../../src/reader/batch.ts";
import { scanText } from "../../src/secret-scan/scan.ts";
import { BATCH_ID, COMMIT, comment, encode, sha256 } from "./support.ts";

const page: CollectedSource = { ...comment("문서"), kind: "web_page", place: { address_sha256: sha256("https://example.com/a") } };
const made = (sources: readonly unknown[], id = BATCH_ID) => makeBatch(id, sources as CollectedSource[]);
const reasonOf = (answer: { ok: boolean; reason?: string }) => (answer.ok ? "ok" : answer.reason);

// 온전한 묶음의 JSON 값. 한 자리씩 고쳐 다시 읽는다.
function wire(): { format: string; id: string; sources: Record<string, unknown>[] } {
  const answer = made([comment("첫째 줄\n둘째 줄"), page]);
  if (!answer.ok) throw new Error(answer.reason);
  return JSON.parse(new TextDecoder().decode(answer.bytes));
}

test("reader 묶음: 만든 바이트를 읽으면 같은 묶음이고, 참조는 글이 아니라 코드가 매긴다", () => {
  const answer = made([comment("첫째 줄\n둘째 줄"), page]);
  if (!answer.ok) throw new Error(answer.reason);
  expect(readBatch(answer.bytes)).toEqual({ ok: true, batch: answer.batch });
  const refs = answer.batch.sources.map(({ ref }) => ref);
  expect(refs.every((ref) => /^src_[0-9a-f]{16}$/.test(ref))).toBe(true);
  // 결과가 보관과 내주기에서 다시 비밀 검사를 지난다.
  expect(scanText(refs.join(" ")).verdict).toBe("clean");
});

test("reader 묶음: 같은 글이라도 자리와 묶음이 다르면 참조가 다르다", () => {
  const refsOf = (id: string) => {
    const answer = made([comment("같은 글"), comment("같은 글")], id);
    return answer.ok ? answer.batch.sources.map(({ ref }) => ref) : [];
  };
  expect(new Set([...refsOf(BATCH_ID), ...refsOf(BATCH_ID.replace("0b", "1b"))]).size).toBe(4);
});

const ISSUE_PLACE = { repository: 42, issue: 7 };
test("reader 묶음: 이슈와 그 댓글의 자리는 커밋이 아니라 이슈 번호다", () => {
  const answer = made([comment("이슈", { kind: "repository_issue", place: ISSUE_PLACE }), comment("댓글", { place: ISSUE_PLACE })]);
  if (!answer.ok) throw new Error(answer.reason);
  expect(answer.batch.sources.map(({ kind, place }) => [kind, place])).toEqual([["repository_issue", ISSUE_PLACE], ["comment", ISSUE_PLACE]]);
  expect(readBatch(answer.bytes)).toEqual({ ok: true, batch: answer.batch });
});

test("reader 묶음: 틀린 원문은 까닭을 붙여 거절한다", () => {
  const { author: _, ...anonymous } = comment("글");
  const cases: readonly (readonly [string, readonly unknown[], string])[] = [
    ["해시가 다른 글", [comment("글", { sha256: sha256("다른 글") })], "hash_mismatch"],
    ["짝 없는 서로게이트", [comment("\ud800")], "source_text"],
    ["원문 없음", [], "source_count"],
    // map은 배열의 빈 자리를 건너뛰어, 검사를 지나지 않은 자리가 null로 적힌다.
    ["비워 둔 자리", Object.assign(new Array(2), { 1: comment("글") }), "shape"],
    ["원문 17개", Array.from({ length: 17 }, () => comment("글")), "source_count"],
    ["모르는 종류", [{ ...comment("글"), kind: "email" }], "shape"],
    ["모르는 쓴 사람", [{ ...comment("글"), author: "maintainer" }], "shape"],
    ["수집 시각 0", [comment("글", { fetched_at: 0 })], "shape"],
    ["커밋이 아닌 이름", [comment("글", { place: { repository: 42, commit: "main" } })], "shape"],
    ["숫자가 아닌 저장소", [{ ...comment("글"), place: { repository: "a/b", commit: COMMIT } }], "shape"],
    ["주소의 해시가 아닌 웹", [{ ...page, place: { address_sha256: "https://example.com" } }], "shape"],
    ["댓글에 웹의 자리", [comment("글", { place: page.place })], "unknown_field"],
    ["웹에 저장소의 자리", [{ ...page, place: comment("글").place }], "unknown_field"],
    ["이슈에 커밋의 자리", [comment("글", { kind: "repository_issue" })], "unknown_field"],
    ["PR에 이슈의 자리", [comment("글", { kind: "pull_request", place: ISSUE_PLACE })], "unknown_field"],
    ["파일에 이슈의 자리", [comment("글", { kind: "repository_file", place: ISSUE_PLACE })], "unknown_field"],
    ["댓글에 커밋과 이슈의 자리", [comment("글", { place: { ...ISSUE_PLACE, commit: COMMIT } })], "unknown_field"],
    ["이슈 번호 0", [comment("글", { kind: "repository_issue", place: { ...ISSUE_PLACE, issue: 0 } })], "shape"],
    ["더 붙은 칸", [{ ...comment("글"), trusted: true }], "unknown_field"],
    ["빠진 칸", [anonymous], "shape"],
    ["상한을 넘는 글", [comment("a".repeat(BATCH_MAX_BYTES))], "too_large"],
  ];
  for (const [label, sources, reason] of cases) expect([label, reasonOf(made(sources))]).toEqual([label, reason]);
  expect(reasonOf(made([comment("글")], "run-1"))).toBe("shape");
});

test("reader 묶음: 옮기는 사이에 바뀐 바이트를 받지 않는다", () => {
  const edited = (edit: (value: ReturnType<typeof wire>) => void) => {
    const value = wire();
    edit(value);
    return reasonOf(readBatch(encode(value)));
  };
  expect(edited(() => {})).toBe("ok");
  expect(edited(({ sources }) => (sources[0]!.text = "바꾼 글"))).toBe("hash_mismatch");
  expect(edited(({ sources }) => (sources[0]!.author = "admin"))).toBe("ref_mismatch");
  expect(edited(({ sources }) => sources.reverse())).toBe("ref_mismatch");
  expect(edited((value) => (value.id = value.id.replace("0b", "1b")))).toBe("ref_mismatch");
  expect(edited((value) => (value.format = "olive-reader-batch/v2"))).toBe("shape");
  const text = JSON.stringify(wire());
  expect(reasonOf(readBatch(encode(text.replace('"repository":42', '"repository":42.000000000000001'))))).toBe("shape");
  expect(reasonOf(readBatch(encode(text.replace('"fetched_at":1766000000000', '"fetched_at":1766000000000.0001'))))).toBe("shape");
  expect(reasonOf(readBatch(encode(text.replace("{", '{"id":"x",'))))).toBe("duplicate_key");
  expect(reasonOf(readBatch(encode(`${text} ${" ".repeat(BATCH_MAX_BYTES)}`)))).toBe("too_large");
  expect(reasonOf(readBatch(encode(text.slice(0, -1))))).toBe("not_json");
  expect(reasonOf(readBatch(new Uint8Array()))).toBe("not_json");
});

test("reader 묶음: 끝의 줄바꿈은 줄을 늘리지 않는다", () => {
  expect(["", "a", "a\n", "a\n\n", "a\nb"].map((text) => linesOf(text).length)).toEqual([0, 1, 1, 2, 2]);
});

// 계약의 공개 면이 이 꼴을 내지 않아 batch.ts에 사본이 있다.
test("reader 묶음: UUID와 SHA-256의 꼴이 계약과 같다", async () => {
  const source = await Bun.file(new URL("../../src/reader/batch.ts", import.meta.url)).text();
  expect(source).toContain(`const UUID = ${UUID};`);
  expect(source).toContain(`const SHA256 = ${SHA256};`);
});
