// 메모를 결과로 만드는 규칙: 이름표 읽기, 코드가 늘 적는 것, 크기와 글자, 비밀.
import { expect, test } from "bun:test";
import { canonicalJson } from "../../src/contract/v1/canonical.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult, type MemoInput, parseMemo, unseenFrom } from "../../src/diagnosis/memo.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import * as plants from "../secret-scan/plants.ts";

const query = (over: Partial<QueryRecord> = {}): QueryRecord => ({ family: "kube", target: "/api/v1/pods", window: null, outcome: "ok", code: null, next: null, cursor: null, ...over });
const build = (over: Partial<MemoInput> = {}) => buildResult({ text: "요약: 끝", queries: [query()], stop: null, complete: true, forbidden: [], limits: LIMITS, ...over });
const texts = (over: Partial<MemoInput>) => build(over).items.map(({ text }) => text);

test("이름표 읽기: 목록 표시와 굵은 글씨, 이름표 아래의 목록, 이어지는 줄", () => {
  expect(parseMemo("메모입니다.\n**요약:** 하나\n- 관찰: 둘\n이어짐\n### 추정:\n1. 셋\n2. 넷\n못 본 것: 다섯\n다음: 여섯")).toEqual({
    summary: ["메모입니다.", "하나"],
    observed: ["둘 이어짐"],
    guess: ["셋", "넷"],
    unseen: ["다섯"],
    next: ["여섯"],
  });
  expect(parseMemo("그냥 쓴 글이다.")).toBeNull();
});

test("이름표 없는 글은 버리지 않고, 사실과 추정을 나누지 않았다고 밝힌다", () => {
  expect(build({ text: "web이 죽는다." }).summary).toBe("모델의 글(사실과 추정을 나누지 않음): web이 죽는다.");
});

test("자리가 모자란 줄은 빼지 않고 마지막 줄에 잇는다", () => {
  const observed = texts({ text: Array.from({ length: 8 }, (_, at) => `관찰: 사실${at}`).join("\n") }).filter((text) => text.startsWith("관찰:"));
  expect(observed).toEqual(["관찰: 사실0", "관찰: 사실1", "관찰: 사실2", "관찰: 사실3", "관찰: 사실4 / 사실5 / 사실6 / 사실7"]);
});

test("못 본 것: 실패의 까닭과 수, 잘린 답을 적고, 이어 읽은 쪽은 잘린 것으로 세지 않는다", () => {
  expect(
    unseenFrom([
      query(),
      query({ outcome: "failed", code: "not_found" }),
      query({ family: "metrics", outcome: "failed", code: "not_configured" }),
      query({ family: "metrics", outcome: "failed", code: "no_answer" }),
      query({ family: "metrics", outcome: "failed", code: "no_answer" }),
      query({ outcome: "partial", next: "c1", target: "/api/v1/events" }),
      query({ cursor: "c1", target: "/api/v1/events" }),
      query({ family: "logs", outcome: "partial", target: "error" }),
      query({ family: "logs", outcome: "refused", code: "queries" }),
    ]),
  ).toEqual([
    "Kubernetes 상태 조회 4번 가운데 1번은 보지 못했다(그 이름의 대상이 없음 1번).",
    "지표: 하나도 보지 못했다. 조회 3번이 모두 실패했다(관측 중계가 제때 답하지 않음 2번, 중계에 로그와 지표의 주소가 없음 1번).",
    "조회 1번은 답의 일부만 봤다: error",
  ]);
});

test("본 곳: 대상과 시간 범위를 적고, 다 못 적으면 몇 곳을 뺐는지 적는다", () => {
  const window = { start: "2026-01-02T03:00:00Z", end: "2026-01-02T03:20:00Z" };
  expect(texts({ queries: [query(), query(), query({ family: "logs", target: "error", window })] })).toContain("본 곳: Kubernetes 상태 /api/v1/pods; 로그 error (2026-01-02T03:00:00Z~2026-01-02T03:20:00Z)");
  const many = texts({ queries: Array.from({ length: 60 }, (_, at) => query({ target: `/api/v1/namespaces/team-${at}/pods` })) }).filter((text) => text.startsWith("본 곳:"));
  const listed = many.join("; ").split(";").length;
  expect([many.length, many[1]!.endsWith(` 외 ${60 - listed}곳`)]).toEqual([2, true]);
});

test("가장 큰 메모도 계약의 크기와 개수 안이고, 계약이 거절하는 글자는 빠진다", () => {
  const long = "가".repeat(5_000);
  const kinds = ["요약", "관찰", "추정", "못 본 것", "다음"];
  const failed = (["kube", "logs", "metrics"] as const).map((family) => query({ family, outcome: "failed", code: "upstream_failed" }));
  const result = build({ text: kinds.flatMap((kind) => Array.from({ length: 9 }, () => `${kind}: ${long}`)).join("\n"), queries: [...Array.from({ length: 57 }, (_, at) => query({ outcome: "partial", target: long + at })), ...failed], stop: "queries", complete: false });
  expect(parseResult(result, "result").items.length).toBeLessThanOrEqual(20);
  expect(Buffer.byteLength(canonicalJson(result))).toBeLessThanOrEqual(16_384);
  // 줄인 자리에서도 코드가 적는 것은 남는다.
  const heads = result.items.map(({ text }) => text.slice(0, text.indexOf(":")));
  expect(["본 곳", "멈춘 까닭", "한계"].filter((head) => !heads.includes(head))).toEqual([]);
  expect(build({ text: "요약: 가\u0000나\u202e다\u2028라\ud800마\u200b바" }).summary).toBe("가 나다 라마바");
});

test("비밀: 가릴 수 있으면 가려 쓰고, 이어 붙여야 드러나는 비밀이면 모델의 글을 모두 뺀다", () => {
  const masked = build({ text: `요약: ${plants.EMAIL} 앞으로 온 메일이 실패한다.` });
  expect([masked.summary.includes("앞으로 온 메일이 실패한다"), masked.summary.includes(plants.EMAIL)]).toEqual([true, false]);
  // 조각 하나하나는 어떤 꼴도 아니다.
  const pieces = plants.GITHUB_TOKEN.match(/.{1,12}/g)!;
  const split = build({ text: ["요약: 원인은 설정이다.", ...pieces.map((piece) => `관찰: ${piece}`)].join("\n") });
  expect([split.summary, pieces.filter((piece) => JSON.stringify(split).includes(piece))]).toEqual(["비밀로 보이는 글이 있어 내지 않음. 조회 1번까지 하고 결론을 내지 못했다.", []]);
  const target = build({ queries: [query({ family: "logs", target: `"${plants.GITHUB_TOKEN}"` })] });
  expect([JSON.stringify(target).includes(plants.GITHUB_TOKEN), target.summary]).toEqual([false, "끝"]);
});

test("파드 이름, 이미지 지문, UID는 비밀로 보지 않는다", () => {
  const line = `관찰: web-7c9d8f6b5d-x2x4z의 이미지는 sha256:${"ab12".repeat(16)}이고 UID는 0f8fad5b-d9cb-469f-a165-70867728950e다.`;
  expect(texts({ text: `요약: 끝\n${line}` })).toContain(line);
});
