// PR 리뷰 내용(v2.md "PR 리뷰 내용 v1")의 쓰기와 읽기. 표본은 봇 저장소가 사본으로 두고 자기 해석기로 견준다.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { limits, type ReviewContent, type ReviewFinding, readReviewContent, reviewContentOf } from "../../../src/contract/v2/index.ts";
import { limits as v1Limits } from "../../../src/contract/v1/index.ts";
import { readText } from "../../files.ts";

interface Samples {
  readonly accept: readonly { name: string; note: string; value: ReviewContent; text: string; byte_length: number; sha256: string }[];
  readonly reject: readonly { name: string; note: string; text: string }[];
}
const SAMPLES = JSON.parse(await readText("contracts/fixtures/pull-review/samples.json")) as Samples;
const bytesOf = (text: string) => new TextEncoder().encode(text);
const base = SAMPLES.accept[0]!.value;
const finding = base.findings[0]!;
const write = ({ v: _, ...review }: ReviewContent) => reviewContentOf(review);
const withFindings = (findings: ReviewFinding[]): ReviewContent => ({ ...base, counts: { P0: 0, P1: findings.length, P2: 0, P3: 0 }, left_out: 0, findings });

test("표본: 받을 것은 값을 한 번 쓴 바이트이고 길이와 지문이 맞는다. 쓰는 쪽이 같은 바이트를 내고 읽는 쪽이 같은 값을 낸다", () => {
  expect(SAMPLES.accept.map(({ value }) => value.verdict)).toEqual(["changes_requested", "pass", "cannot_review"]);
  for (const { name, value, text, byte_length, sha256 } of SAMPLES.accept) {
    const bytes = bytesOf(text);
    expect([bytes.length, createHash("sha256").update(bytes).digest("hex")], name).toEqual([byte_length, sha256]);
    expect(write(value), name).toEqual(bytes);
    expect(readReviewContent(bytes), name).toEqual(value);
  }
});

test("표본: 거절할 것은 하나도 읽지 않고, 그 값을 쓰지도 않는다", () => {
  expect(SAMPLES.reject.length).toBeGreaterThan(0);
  for (const { name, text } of SAMPLES.reject) {
    expect(readReviewContent(bytesOf(text)), name).toBeNull();
    const rewritten = write(JSON.parse(text));
    // 표기만 틀린 것은 값이 맞아 바른 바이트로 쓰인다.
    if (rewritten !== null) expect(new TextDecoder().decode(rewritten), name).not.toBe(text);
  }
});

test("바이트: BOM, 잘못된 UTF-8, 잘린 글, 앞뒤에 붙은 글을 읽지 않는다", () => {
  const bytes = bytesOf(SAMPLES.accept[0]!.text);
  for (const bad of [new Uint8Array(), Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes), bytes.slice(0, -1), Uint8Array.of(...bytes, 0x20), bytes.map((byte) => (byte === 0xeb ? 0xff : byte))]) {
    expect(readReviewContent(bad)).toBeNull();
  }
});

test("상한: 지적의 수, 글자 수(코드 포인트), 전체 바이트를 끝까지 받고 하나를 넘으면 쓰지도 읽지도 않는다", () => {
  const accepted = (review: ReviewContent) => {
    const bytes = write(review);
    expect(readReviewContent(bytesOf(JSON.stringify(review))) !== null).toBe(bytes !== null);
    return bytes !== null;
  };
  const many = (count: number) => withFindings(Array.from({ length: count }, () => finding));
  expect([many(limits.REVIEW_FINDINGS_MAX), many(limits.REVIEW_FINDINGS_MAX + 1)].map(accepted)).toEqual([true, false]);
  for (const [name, max] of [["path", limits.REVIEW_PATH_MAX_CHARS], ["title", limits.REVIEW_TITLE_MAX_CHARS], ["detail", limits.REVIEW_DETAIL_MAX_CHARS]] as const) {
    const sized = (length: number) => withFindings([{ ...finding, [name]: "😀".repeat(length) }]);
    expect([sized(max), sized(max + 1)].map(accepted), name).toEqual([true, false]);
  }
  const heavy = (last: number) => withFindings([...Array.from({ length: 10 }, () => ({ ...finding, detail: "가".repeat(1_000) })), ...Array.from({ length: 3 }, (_, at) => ({ ...finding, detail: "a".repeat(at === 2 ? last : 300) }))]);
  const room = limits.REVIEW_MAX_BYTES - bytesOf(JSON.stringify(heavy(0))).length;
  expect(room).toBeGreaterThan(0);
  expect(room).toBeLessThan(limits.REVIEW_DETAIL_MAX_CHARS);
  expect([heavy(room), heavy(room + 1)].map(accepted)).toEqual([true, false]);
});

test("리뷰 작업자의 결과 하나는 언제나 이 상한 안에 든다", () => {
  expect(limits.REVIEW_MAX_BYTES).toBeGreaterThanOrEqual(2 * v1Limits.RESULT_MAX_BYTES);
  expect(limits.REVIEW_FINDINGS_MAX).toBeGreaterThanOrEqual(v1Limits.RESULT_MAX_ITEMS);
  expect(limits.REVIEW_PATH_MAX_CHARS).toBeGreaterThanOrEqual(v1Limits.RESULT_ITEM_MAX_CHARS);
});
