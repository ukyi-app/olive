// 메모를 결과로 만드는 규칙: 이름표 읽기, 코드가 늘 적는 것, 크기와 글자, 비밀.
import { expect, test } from "bun:test";
import { canonicalJson } from "../../src/contract/v1/canonical.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult, type MemoInput, parseMemo, unseenFrom } from "../../src/diagnosis/memo.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import { fastest } from "../fastest.ts";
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
      query({ outcome: "failed", code: "upstream_rejected" }),
      query({ family: "metrics", outcome: "failed", code: "not_configured" }),
      query({ family: "metrics", outcome: "failed", code: "no_answer" }),
      query({ family: "metrics", outcome: "failed", code: "no_answer" }),
      query({ outcome: "partial", next: "c1", target: "/api/v1/events" }),
      query({ cursor: "c1", target: "/api/v1/events" }),
      query({ family: "logs", outcome: "partial", target: "error" }),
      query({ family: "logs", outcome: "partial", target: "panic", newest: true }),
      query({ family: "logs", outcome: "refused", code: "queries" }),
    ]),
  ).toEqual([
    "Kubernetes 상태 조회 4번 가운데 1번은 보지 못했다(질의가 틀림 1번).",
    "지표: 하나도 보지 못했다. 조회 3번이 모두 실패했다(관측 중계가 제때 답하지 않음 2번, 중계에 로그와 지표의 주소가 없음 1번).",
    "조회 2번은 답의 일부만 봤다: error; panic (새 줄부터 본 것)",
  ]);
});

test("못 본 것: 로그의 글을 넘기지 않는다는 답은 실패로 세지 않고, 진짜 실패는 그대로 실패로 남는다", () => {
  const closed = query({ family: "logs", outcome: "failed", code: "log_text_withheld" });
  const failed = query({ family: "logs", outcome: "failed", code: "upstream_timeout" });
  const hits = query({ family: "logs", withheld: true });
  const said = "로그의 글은 보지 않게 되어 있다.";
  const cases: readonly (readonly [string, readonly QueryRecord[], readonly string[]])[] = [
    ["거절만", [closed, closed], [said]],
    ["거절 뒤 건수를 셈", [closed, hits], [said]],
    ["거절과 실패", [closed, failed], [`로그: 하나도 보지 못했다. 조회 1번이 모두 실패했다(뒤쪽 서버가 제때 답하지 않음 1번). ${said}`]],
    ["거절, 실패, 건수", [closed, failed, hits], [`로그 조회 2번 가운데 1번은 보지 못했다(뒤쪽 서버가 제때 답하지 않음 1번). ${said}`]],
    ["실패만", [failed], ["로그: 하나도 보지 못했다. 조회 1번이 모두 실패했다(뒤쪽 서버가 제때 답하지 않음 1번)."]],
    ["글을 넘기는 클러스터", [query({ family: "logs" })], []],
  ];
  for (const [label, queries, written] of cases) expect([label, unseenFrom(queries)]).toEqual([label, [...written]]);
});

test("못 본 것: 오류 구절을 셌으면 다른 로그 조회의 실패를 로그 전체를 못 본 것으로 적지 않는다", () => {
  const counted = query({ family: "logs", target: "정한 오류 구절 homelab-bot", phrases: { app: "homelab-bot", found: 0, zero: 9, unseen: [] } });
  const failed = query({ family: "logs", outcome: "failed", code: "no_answer" });
  const miscalled = query({ family: "logs", target: "log_phrases", outcome: "failed", code: "bad_arguments" });
  const why = "관측 중계가 제때 답하지 않음 1번";
  const cases: readonly (readonly [string, readonly QueryRecord[], readonly string[]])[] = [
    ["센 것뿐", [counted], []],
    ["셌고 다른 조회는 실패", [counted, failed], [`오류 구절 세기 외의 로그 조회 1번은 실패했다(${why}).`]],
    ["셌고 앱의 이름을 틀림", [counted, miscalled], ["오류 구절 세기 1번은 잘못 불러 세지 못했다."]],
    ["셌고 글의 거절과 실패", [counted, failed, query({ family: "logs", outcome: "failed", code: "log_text_withheld" })], [`오류 구절 세기 외의 로그 조회 1번은 실패했다(${why}). 로그의 글은 보지 않게 되어 있다.`]],
    ["이름을 틀린 것뿐", [miscalled], ["로그: 하나도 보지 못했다. 조회 1번이 모두 실패했다(조회를 잘못 부름 1번)."]],
    ["셌고 다른 조회는 일부 실패", [counted, failed, query({ family: "logs" })], [`오류 구절 세기 외의 로그 조회 2번 가운데 1번은 보지 못했다(${why}).`]],
    ["다른 갈래의 실패는 그대로", [counted, query({ family: "metrics", outcome: "failed", code: "no_answer" })], [`지표: 하나도 보지 못했다. 조회 1번이 모두 실패했다(${why}).`]],
  ];
  for (const [label, queries, written] of cases) expect([label, unseenFrom(queries)]).toEqual([label, [...written]]);
});

test("못 본 것: 이어 읽기가 온전한 답으로 끝나야 앞쪽을 다 본 것으로 센다", () => {
  const first = query({ outcome: "partial", next: "c1" });
  const middle = query({ outcome: "partial", cursor: "c1", next: "c2" });
  const cut = (count: number) => [`조회 ${count}번은 답의 일부만 봤다: /api/v1/pods`];
  expect(unseenFrom([first, middle, query({ cursor: "c2" })])).toEqual([]);
  expect(unseenFrom([first, query({ outcome: "absent", code: "not_found", cursor: "c1" })])).toEqual(cut(1));
  expect(unseenFrom([first, middle, query({ outcome: "absent", code: "not_found", cursor: "c2" })])).toEqual(cut(2));
  expect(unseenFrom([first, middle])).toEqual(cut(2));
  expect(texts({ queries: [first, query({ outcome: "absent", code: "not_found", cursor: "c1" })] })).toContain("못 본 것: 조회 1번은 답의 일부만 봤다: /api/v1/pods");
});

test("본 곳: 대상과 시간 범위를 적고, 다 못 적으면 몇 곳을 뺐는지 적는다", () => {
  const window = { start: "2026-01-02T03:00:00Z", end: "2026-01-02T03:20:00Z" };
  expect(texts({ queries: [query(), query(), query({ family: "logs", target: "error", window })] })).toContain("본 곳: Kubernetes 상태 /api/v1/pods; 로그 error (01-02 12:00~12:20 한국 시간)");
  const many = texts({ queries: Array.from({ length: 60 }, (_, at) => query({ target: `/api/v1/namespaces/team-${at}/pods` })) }).filter((text) => text.startsWith("본 곳:"));
  const listed = many.join("; ").split(";").length;
  expect([many.length, many[1]!.endsWith(` 외 ${60 - listed}곳`)]).toEqual([2, true]);
});

test("본 곳: 창은 한국 시간 하나로 적고, 조회문 안의 시각과 조회 기록은 그대로 둔다", () => {
  const place = (start: string, end: string, target = "error") => {
    const asked = query({ family: "logs", target, window: { start, end } });
    const before = structuredClone(asked);
    const line = texts({ queries: [asked] }).find((text) => text.startsWith("본 곳: "));
    expect(asked).toEqual(before);
    return line;
  };
  const windows: readonly (readonly [string, string, string])[] = [
    // UTC로는 하루 전이다.
    ["2026-12-27T20:40:00Z", "2026-12-27T21:40:00Z", "12-28 05:40~06:40 한국 시간"],
    ["2026-12-27T14:40:00Z", "2026-12-27T15:10:00Z", "12-27 23:40~12-28 00:10 한국 시간"],
    // UTC로만 날이 바뀐다.
    ["2026-12-27T23:40:00Z", "2026-12-28T00:40:00Z", "12-28 08:40~09:40 한국 시간"],
    ["2026-12-31T14:40:00Z", "2026-12-31T15:10:00Z", "12-31 23:40~01-01 00:10 한국 시간"],
    // 중계는 밀리초까지 준다.
    ["2026-12-27T20:40:59.999Z", "2026-12-27T21:40:59.999Z", "12-28 05:40~06:40 한국 시간"],
    // 한 시점과, 분까지 적으면 한 시점인 창.
    ["2026-12-27T15:00:00.000Z", "2026-12-27T15:00:00.000Z", "12-28 00:00 한국 시간"],
    ["2026-12-27T20:40:10Z", "2026-12-27T20:40:50Z", "12-28 05:40 한국 시간"],
    // 읽지 못하는 시각이 메모를 없애지 않는다.
    ["2026-99-99T00:00:00Z", "2026-12-27T21:40:00Z", "2026-99-99T00:00:00Z~2026-12-27T21:40:00Z"],
  ];
  expect(windows.map(([start, end]) => place(start, end))).toEqual(windows.map(([, , shown]) => `본 곳: 로그 error (${shown})`));
  const target = "_time:[2026-12-27T20:40:00Z, 2026-12-27T21:40:00Z] error";
  expect(place("2026-12-27T20:40:00Z", "2026-12-27T21:40:00Z", target)).toBe(`본 곳: 로그 ${target} (12-28 05:40~06:40 한국 시간)`);
});

test("본 곳: 조회문을 뺀 줄에는 창도 싣지 않는다", () => {
  const window = { start: "2026-12-27T20:40:00Z", end: "2026-12-27T21:40:00Z" };
  const lines = texts({ queries: HALVES.map((target) => query({ family: "logs", target, window })), forbidden: [HALVES.join("")] });
  expect(lines).toContain("본 곳: 로그 2번(조회문은 비밀로 보이는 글이 있어 내지 않음)");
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

test("비밀: 쿠키를 가려도 다음 줄의 결론은 남고, 줄을 넘는 값은 이어서 가린다", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["로그인 요청에 Cookie: sid=hunterplain 이 실려 온다.\n결론은 Path 설정이 틀렸다는 것이다.\n재시작은 상관없다.", "로그인 요청에 Cookie: [masked:assignment] 결론은 Path 설정이 틀렸다는 것이다. 재시작은 상관없다."],
    ["Cookie: a=b;\nc=hunterplain\n결론은 Path다.", "Cookie: [masked:assignment] 결론은 Path다."],
    ['password="hunter\nplain" 결론은 Path다.', 'password="[masked:assignment]" 결론은 Path다.'],
    ['password="hunter\n비밀 plain" 결론은 Path다.', 'password="[masked:assignment]" 결론은 Path다.'],
  ];
  for (const [text, summary] of cases) expect([text, build({ text: `요약: ${text}` }).summary]).toEqual([text, summary]);
  // 이은 항목끼리도 같다.
  expect(build({ text: "요약: Cookie: sid=hunterplain\n- 원인은 Path다." }).summary).toBe("Cookie: [masked:assignment] 원인은 Path다.");
});

const DROPPED = "비밀로 보이는 글이 있어 내지 않음. 조회 1번까지 하고 결론을 내지 못했다.";
const BEGIN = plants.PRIVATE_KEY.split("\n")[0]!;
const END = plants.PRIVATE_KEY.split("\n")[2]!;

test("비밀: 여러 줄로 나뉜 개인 키의 본문이 남으면 모델의 글을 모두 뺀다", () => {
  const pieces = ["MIIEabcdefgh", "ijkl/mnop+qrst", "uv=="];
  const forms: readonly (readonly [string, string])[] = [
    ["줄마다 이름표", [BEGIN, ...pieces, END].map((line) => `관찰: ${line}`).join("\n")],
    ["줄마다 목록", ["관찰:", ...[BEGIN, ...pieces, END].map((line) => `- ${line}`)].join("\n")],
    ["끝 줄이 없음", [BEGIN, ...pieces].map((line) => `관찰: ${line}`).join("\n")],
    ["설명이 섞임", [`관찰: 첫 줄은 ${BEGIN}`, ...pieces.map((line) => `관찰: ${line} 이 이어진다`), `관찰: ${END}`].join("\n")],
  ];
  for (const [label, lines] of forms) {
    const result = build({ text: `요약: 원인은 A다.\n${lines}` });
    expect([label, result.summary, pieces.filter((piece) => JSON.stringify(result).includes(piece))]).toEqual([label, DROPPED, []]);
  }
});

test("비밀: 따로 한 줄인 이름과 값은 앞줄에 이어져도 값만 가린다", () => {
  expect(build({ text: "설정은 이렇다\npassword: hunterabc\n파드는 정상이다" }).summary).toBe("모델의 글(사실과 추정을 나누지 않음): 설정은 이렇다 password: [masked:assignment] 파드는 정상이다");
  for (const line of ["password: hunterabc", "  password: hunterabc", "> password: hunterabc", "**password:** hunterabc", "password: hunter\u001b[31mabc"]) {
    const result = build({ text: `요약: 원인은 A다.\n관찰: 설정\n${line}\n파드는 정상이다` });
    expect([line, result.summary, result.items[0]!.text]).toEqual([line, "원인은 A다.", "관찰: 설정 password: [masked:assignment] 파드는 정상이다"]);
  }
});

test("비밀: 이름의 다음 줄에 온 값이 남으면 모델의 글을 모두 뺀다", () => {
  for (const lines of ["관찰: 설정\npassword: |\n  correct horse battery\n끝이다", "관찰: 설정\n- password: >-\n    correct horse battery", "관찰: password:\n  correct horse battery"]) {
    const result = build({ text: `요약: 원인은 A다.\n${lines}` });
    expect([lines, result.summary, JSON.stringify(result).includes("horse")]).toEqual([lines, DROPPED, false]);
  }
  expect(JSON.stringify(build({ text: "설정은 이렇다\npassword: |\n  correct horse battery" }))).not.toContain("horse");
});

test("비밀: 자리가 모자라 이은 줄이나 조회문에 쪼개진 토큰도 남기지 않는다", () => {
  const pieces = plants.GITHUB_TOKEN.match(/.{1,12}/g)!;
  const left = (over: Partial<MemoInput>) => {
    const text = JSON.stringify(build(over));
    return pieces.filter((piece) => text.includes(piece));
  };
  expect(left({ text: ["요약: 끝", ...["하나", "둘", "셋", "넷", ...pieces].map((line) => `관찰: ${line}`)].join("\n") })).toEqual([]);
  const queries = pieces.map((target) => query({ family: "logs", target }));
  expect([left({ queries }), build({ queries }).summary]).toEqual([[], "끝"]);
});

test("비밀의 꼴을 말하기만 한 메모는 결론과 관찰이 남는다", () => {
  const memos: readonly (readonly [string, string])[] = [
    [`tls.key가 ${BEGIN} 로 시작하지 않는다.\n관찰: CrashLoopBackOff\n관찰: nginx 재시작 12번`, "관찰: nginx 재시작 12번"],
    ["Secret을 못 찾는다.\n관찰: 설정은 이렇다\n  secret: web-tls\n  port: 8443\n관찰: postgres 재시작 7번", "관찰: postgres 재시작 7번"],
    ["비밀번호가 비었다.\n관찰: password:\n  값이 적혀 있지 않다\n관찰: 재시작 7번", "관찰: 재시작 7번"],
    ["인증이 틀렸다.\n관찰: password: [masked:assignment]\n관찰: token=$TOKEN 으로 부른다", "관찰: token=$TOKEN 으로 부른다"],
  ];
  for (const [text, line] of memos) {
    const result = build({ text: `요약: ${text}` });
    expect([text, result.summary === DROPPED, result.items.map((item) => item.text).includes(line)]).toEqual([text, false, true]);
  }
});

// 꼴로는 비밀인지 알 수 없는 값이다. 다른 검사가 먼저 가리면 이 검사를 본 것이 아니다.
const OWN = "OWN-not-a-real-credential-mQ7x2Vb9Lk4Tz8Rm";
const PIECE = OWN.slice(-16);
const HALVES = [PIECE.slice(0, 8), PIECE.slice(8)] as const;
const kept = (over: Partial<MemoInput>) => {
  const { summary, items } = build({ forbidden: [OWN], ...over });
  return [summary, ...items.map(({ text }) => text)];
};

test("자격: 조각이 든 줄은 자격 전체가 든 줄처럼 그 줄만 내지 않는다", () => {
  for (const value of [OWN, PIECE, PIECE.match(/.{1,5}/g)!.join(" "), PIECE.match(/.{1,5}/g)!.join("\u200b"), PIECE.match(/.{1,5}/g)!.join("\n")]) {
    const lines = kept({ text: `요약: 끝\n관찰: 재시작 7번.\n관찰: 값은 ${value}\n다음: 본다.` });
    expect([value, ...lines.slice(0, 4)]).toEqual([value, "끝", "관찰: 재시작 7번.", "관찰: 비밀로 보이는 글이 있어 내지 않음", "다음: 본다."]);
  }
  // 이름표 없는 글과 조회문.
  expect(kept({ text: `값은 ${PIECE} 이다.` }).join("\n")).not.toContain(PIECE);
  expect(kept({ queries: [query({ family: "logs", target: `"${PIECE}"` })] })).toEqual(["끝", expect.stringMatching(/^본 곳: .*비밀로 보이는 글이 있어 내지 않음/), expect.stringMatching(/^한계: /)]);
});

test("자격: 여러 줄에 나눠 실린 차례로만 이어지는 조각이 있으면 모델의 글을 빼고, 조회 기록과 멈춘 까닭은 남긴다", () => {
  const [front, back] = HALVES;
  const splits = [
    `요약: 끝\n관찰: ${front}\n관찰: ${back}`,
    `관찰: ${back}\n요약: 끝 ${front}`,
    // 코드가 적는 줄이 사이에 끼는 자리와, 자리가 모자라 " / "로 이은 자리.
    `요약: 끝\n못 본 것: ${front}\n다음: ${back}`,
    `요약: 끝\n${"관찰: 재시작.\n".repeat(5)}관찰: ${front}\n관찰: ${back}`,
    // 색 코드를 빼야 이어지는 표시.
    `요약: 끝\n관찰: password=demo ${front} [mas\\e[3**1mked:email]\n관찰: ${back}`,
  ];
  for (const text of splits) {
    const lines = kept({ text, stop: "queries" });
    expect([text, lines.filter((line) => HALVES.some((half) => line.includes(half)))]).toEqual([text, []]);
    expect(lines).toEqual(["비밀로 보이는 글이 있어 내지 않음. 조회 1번까지 하고 결론을 내지 못했다.", "멈춘 까닭: 조회 횟수 상한(60번)에 닿아 멈췄다.", "본 곳: Kubernetes 상태 /api/v1/pods", expect.stringMatching(/^한계: /)]);
  }
  // 조회문 둘에 나뉜 것은 조회문만 뺀다.
  const places = kept({ queries: HALVES.map((half) => query({ family: "logs", target: half })) });
  expect(places).toEqual(["끝", expect.stringMatching(/^본 곳: 로그 2번/), expect.stringMatching(/^한계: /)]);
});

test("자격: 실리지 않는 조회나 코드가 적는 글이 사이에 끼어도, 실린 차례로 이어지는 조회문은 내지 않고 조회의 수는 남긴다", () => {
  const [front, back] = HALVES;
  const at = (target: string, over: Partial<QueryRecord> = {}) => query({ family: "metrics", target, ...over });
  const window = { start: "2026-01-02T03:00:00Z", end: "2026-01-02T03:20:00Z" };
  const failed = at("up", { outcome: "failed", code: "no_answer" });
  const refused = at("up", { outcome: "refused", code: "queries" });
  const long = "x".repeat(400);
  // 가려질 값 안에 코드가 조회문 사이에 넣는 글("; ")이 있다.
  const KEY_LINE = `${BEGIN}ab; cd${END}`;
  const splits: readonly (readonly [string, readonly QueryRecord[], string?])[] = [
    ["실패한 조회", [at(front, { empty: true }), failed, at(back, { empty: true })]],
    ["거절된 조회", [at(front, { window }), refused, at(back, { outcome: "absent", code: "not_found" })]],
    ["다시 물은 같은 자리", [at("up"), at(front), at("up"), at(back)]],
    ["일부만 본 조회 사이의 온전한 조회", [at(front, { outcome: "partial" }), at("up"), at(back, { outcome: "partial", newest: true })]],
    ["길어서 잘린 조회문의 뒷부분", [at(`${"x ".repeat(72)}${front}${long}`), at(back)]],
    ["모델의 글과 본 곳", [at("up", { outcome: "failed", code: "no_answer" }), at(back)], `요약: 끝\n다음: ${front}`],
    ["모델의 못 본 것과 일부만 본 조회", [at("up"), at(back, { outcome: "partial" })], `요약: 끝\n못 본 것: ${front}`],
    ["모델의 다음을 사이에 둔 일부만 본 조회와 본 곳", [at(back), at(front, { outcome: "partial" })], "요약: 끝\n다음: 본다."],
    ["일부만 본 조회와 모델의 다음", [at(front, { outcome: "partial" }), at("up")], `요약: 끝\n다음: ${back}`],
    ["가린 표시", [at(back)], `요약: 끝\n다음: ${front} ${plants.EMAIL}`],
    ["모델이 옮겨 적은 표시", [at(back)], `요약: 끝\n다음: ${front} [masked:email]`],
    ["가린 값 안에 구분 글자와 같은 글이 있는 조회문", [at(`${front} ${KEY_LINE}`, { outcome: "partial" }), at("up"), at(`${plants.EMAIL} ${back}`, { outcome: "partial" })]],
    ["색 코드를 빼야 이어지는 표시가 든 조회문", [at(`${plants.EMAIL} ${front} [mas\\e[31mked:email]`, { outcome: "partial" }), at("up"), at(back, { outcome: "partial" })]],
    ["가린 조회문과 그 뒤의 구분 글자", [at(`${plants.EMAIL} ${front}`, { outcome: "partial" }), at(`${back} ${plants.EMAIL} up`, { outcome: "partial", newest: true })]],
  ];
  for (const [name, queries, text] of splits) {
    const lines = kept({ queries, ...(text === undefined ? {} : { text }) });
    expect([name, lines.filter((line) => line.includes(front)).length * lines.filter((line) => line.includes(back)).length]).toEqual([name, 0]);
    expect([name, lines.filter((line) => line.startsWith("못 본 것: 지표 조회")).length]).toEqual([name, queries.includes(failed) || queries.some(({ outcome }) => outcome === "failed") ? 1 : 0]);
    expect([name, lines[0]]).toEqual([name, "끝"]);
  }
  expect(kept({ queries: splits[0]![1] })).toContain("본 곳: 지표 2번(조회문은 비밀로 보이는 글이 있어 내지 않음)");
  // 다른 비밀의 꼴도 같은 차례로 본다.
  const pieces = plants.GITHUB_TOKEN.match(/.{1,12}/g)!;
  const shown = JSON.stringify(build({ queries: pieces.flatMap((piece) => [at(piece), failed]) }));
  expect(pieces.filter((piece) => shown.includes(piece))).toEqual([]);
});

test("자격: 코드가 넣은 글이 상한의 어느 글자에서 잘려도, 그 앞뒤로 이어지는 조각은 내지 않는다", () => {
  const [front, back] = HALVES;
  const at = (target: string, over: Partial<QueryRecord> = {}) => query({ family: "metrics", target, outcome: "partial", ...over });
  const padded = (count: number) => `up{job!="${"x".repeat(count)}"} or ${front}`;
  const window = { start: "2026-01-02T03:00:00Z", end: "2026-01-02T03:20:00Z" };
  // 다시 물은 자리는 한 번만 실린다. 기록의 차례로는 두 조각 사이에 다른 조회가 있고, 실린 차례로는 없다.
  const up = at("up", { outcome: "ok" });
  const around = (found: QueryRecord) => [up, found, up, at(back, { outcome: "ok" })];
  const next = `요약: 끝\n다음: ${back}`;
  const long = "가".repeat(600);
  const full = ["요약", ...Array(5).fill("관찰"), ...Array(3).fill("추정"), "못 본 것", "못 본 것"].map((label) => `${label}: ${long}`).join("\n");
  // 앞 조각 바로 뒤에 코드가 넣는 글(잘릴 수 있는 것과 그 뒤에 이어지는 것), 앞 조각을 미는 채움의 범위, 메모.
  const cases: readonly (readonly [string, string, string, readonly [number, number], (count: number) => Partial<MemoInput>])[] = [
    ["조회문 사이", "; ", "", [430, 465], (count) => ({ text: next, queries: [at(padded(count)), at('up{job!=""}')] })],
    ["새 줄", " (새 줄부터 본 것); ", "", [400, 465], (count) => ({ text: next, queries: [at(padded(count), { newest: true }), at('up{job!=""}')] })],
    ["전체 크기에 맞춘 항목", " (새 줄부터 본 것); ", "", [130, 330], (count) => ({ text: `${full}\n다음: ${back} ${long}\n다음: ${long}`, queries: [at(padded(count), { newest: true }), at('up{job!=""}')] })],
    ["시각", " (01-02 12:00~12:20 한국 시간)", "; 지표 ", [70, 140], (count) => ({ queries: around(at(padded(count), { outcome: "ok", window })) })],
    ["대상 없음", " (대상 없음)", "; 지표 ", [100, 140], (count) => ({ queries: around(at(padded(count), { outcome: "absent", code: "not_found" })) })],
    ["0건", " (0건)", "; 지표 ", [100, 140], (count) => ({ queries: around(at(padded(count), { outcome: "ok", empty: true })) })],
    ["모델의 줄 사이", " / ", "", [470, 495], (count) => ({ text: `요약: 끝\n${"관찰: 재시작.\n".repeat(4)}관찰: ${"x".repeat(count)} ${front}\n관찰: 그 뒤로는 재시작이 없다.\n추정: ${back}` })],
  ];
  for (const [name, inserted, following, [from, to], input] of cases) {
    const cutAt = new Set<number>();
    for (let count = from; count <= to; count += 1) {
      const open = kept({ ...input(count), forbidden: [] });
      const lines = kept(input(count));
      // 검사하지 않은 메모에서 앞 조각 뒤에 남은 글이 코드가 넣은 글의 앞부분뿐이면 두 조각이 이어진 것이다.
      const rest = open.find((line) => line.includes(front))?.split(front)[1]!.split("…(줄임)");
      const joined = rest !== undefined && (inserted.startsWith(rest[0]!) || rest[0]!.startsWith(inserted + following + back));
      if (joined && rest.length > 1) cutAt.add(rest[0]!.length);
      expect([name, count, HALVES.every((half) => lines.some((line) => line.includes(half)))]).toEqual([name, count, rest !== undefined && !joined]);
      if (rest !== undefined && !joined) expect(lines).toEqual(open);
    }
    // 뒤에 다른 조회문이나 줄이 이어지지 않으면 자른 표시의 길이만큼은 늘 함께 잘려, 끝 쪽 글자에서만 잘리는 자리가 없다.
    const deepest = following === "" ? inserted.length : inserted.length - [..."…(줄임)"].length - 1;
    expect([name, [...cutAt].sort((a, b) => a - b)]).toEqual([name, Array.from({ length: deepest + 1 }, (_, length) => length)]);
  }
  // 조회문만 빠지고 일부만 본 조회의 수와 모델의 다음 할 일은 남는다.
  for (const count of [445, 446]) expect(kept(cases[0]![4](count))).toEqual(expect.arrayContaining(["못 본 것: 조회 2번은 답의 일부만 봤다.", `다음: ${back}`]));
});

test("실리지 않는 조회문에만 자격이 있으면 본 곳의 조회문을 그대로 싣는다", () => {
  const lines = kept({ queries: [query(), query({ family: "logs", target: PIECE, outcome: "failed", code: "no_answer" })] });
  expect([lines.includes("본 곳: Kubernetes 상태 /api/v1/pods"), lines.join("\n").includes(PIECE)]).toEqual([true, false]);
});

test("자격: 해시, 지문, 커밋, 파드와 자격의 머리글자를 말하는 보통 메모는 글자까지 그대로다", () => {
  // 실제 자격과 같은 머리를 쓴다. 메모가 그 머리를 말하기만 한 것은 조각이 아니다.
  const forbidden = [`${["sk", "ant", "oat01"].join("-")}-${"Zq81Xw".repeat(16)}`];
  const text = [
    "요약: web-7c9d8f6b5d-x2x4z가 커밋 a197541c6f22f9b2685ccfc736f1d78801e81c82 뒤로 죽는다.",
    `관찰: 이미지는 ghcr.io/example/web@sha256:${"9f86d081884c7d65".repeat(4)}이다.`,
    "관찰: UID 0f8fad5b-d9cb-469f-a165-70867728950e, ReplicaSet web-7c9d8f6b5d, 노드 worker-01.",
    "관찰: 로그에 sk-ant-oat01-로 시작하는 값이 없다는 오류가 있다.",
    "추정: resourceVersion 184467440737 뒤에 설정이 바뀌었다.",
    "다음: kubectl -n web rollout undo deployment/web 을 검토한다.",
  ].join("\n");
  const plain = build({ text });
  expect(plain.summary).toContain("a197541c6f22f9b2685ccfc736f1d78801e81c82");
  expect(build({ text, forbidden })).toEqual(plain);
});

test("파드 이름, 이미지 지문, UID는 비밀로 보지 않는다", () => {
  const line = `관찰: web-7c9d8f6b5d-x2x4z의 이미지는 sha256:${"ab12".repeat(16)}이고 UID는 0f8fad5b-d9cb-469f-a165-70867728950e다.`;
  expect(texts({ text: `요약: 끝\n${line}` })).toContain(line);
});

test("본 곳: 0건인 조회와 없는 대상을 그렇게 적고, 없다는 답은 본 것으로 센다", () => {
  const window = { start: "2026-01-02T03:00:00Z", end: "2026-01-02T03:20:00Z" };
  const absent = query({ target: "/api/v1/namespaces/web/pods/none", outcome: "absent", code: "not_found" });
  const result = build({ text: "요약: 그런 파드는 없다.", queries: [absent, query({ family: "logs", target: "{app=\"wbe\"}", window, empty: true })] });
  expect(result.summary).toBe("그런 파드는 없다.");
  const lines = result.items.map(({ text }) => text);
  expect(lines).toContain('본 곳: Kubernetes 상태 /api/v1/namespaces/web/pods/none (대상 없음); 로그 {app="wbe"} (01-02 12:00~12:20 한국 시간) (0건)');
  expect(lines.filter((text) => text.startsWith("못 본 것:"))).toEqual([]);
  // 이어 읽은 마지막 쪽이 빈 것은 자료가 없었다는 뜻이 아니다.
  expect(texts({ queries: [query({ outcome: "partial", next: "c1" }), query({ cursor: "c1", empty: true })] })).toContain("본 곳: Kubernetes 상태 /api/v1/pods");
});

// 하나씩은 비밀의 꼴이 아니지만 다른 글과 이으면 token="…" 같은 꼴이 되는 조회문과, 그런 말이 든 조회문이다.
const QUERIES = [
  '{namespace="web"} error', '_msg:"token="', '_msg:~"token: "', '{app="web"} "password="', '"secret:" error', '{app="web"} password=', '{app="web"} token:', "api_key='", '"access_token":', '"DB_PASSWORD"=',
  "secret: |", "--password", '_msg:"--token "', '"Bearer "', '_msg:"requirepass "', '_msg:"redis-cli -a "', '"-u admin:"', '"postgres://web:"', '"-----BEGIN PRIVATE KEY-----"', '"ghp_"',
  '{namespace="web"} "password authentication failed"', '{namespace="web"} "invalid token"', '{container="auth"} "token" "expired"', '"imagePullSecrets"', "map[token:", '"@example.com"',
];

test("조회문을 어떻게 이어도 모델의 결론, 못 본 것의 수, 멈춘 까닭이 남는다", () => {
  const failed = query({ outcome: "failed", code: "unreachable" });
  const lost: string[] = [];
  for (const a of QUERIES)
    for (const b of QUERIES)
      for (const outcome of ["ok", "partial"] as const) {
        const result = build({ text: "요약: 원인은 A다.\n관찰: 재시작 7번", queries: [query({ family: "logs", target: a, outcome }), query({ family: "logs", target: b, outcome }), failed], stop: "time" });
        const lines = result.items.map(({ text }) => text);
        const kept =
          result.summary === "원인은 A다." &&
          lines.includes("관찰: 재시작 7번") &&
          lines.includes("못 본 것: Kubernetes 상태: 하나도 보지 못했다. 조회 1번이 모두 실패했다(관측 중계에 닿지 못함 1번).") &&
          (outcome === "ok" || lines.some((text) => text.startsWith("못 본 것: 조회 2번은 답의 일부만 봤다"))) &&
          lines.includes("멈춘 까닭: 시간 상한(5분)이 가까워 조회를 멈췄다.") &&
          lines.some((text) => text.startsWith("본 곳: 로그 "));
        if (!kept) lost.push(`${outcome} ${a} + ${b}`);
      }
  expect(lost).toEqual([]);
});

test("가림 표시가 아주 많은 줄도 표시의 수에 비례하는 시간에 끝난다", () => {
  const queries = [query({ family: "metrics", target: `up{job="${plants.EMAIL}"}`, outcome: "partial" })];
  for (const word of ["[masked] ", `${plants.EMAIL} `]) {
    const text = `요약: 끝\n관찰: 응답 ${word.repeat(8_192)}\n다음: 다시 본다.`;
    expect(fastest(2_000, () => build({ text, queries, forbidden: [OWN] })), word).toBeLessThan(2_000);
  }
}, 60_000);

test("비밀의 머리글자를 말하는 조회문 뒤에 가린 조회문이 있으면, 그 뒤의 글을 머리글자에 잇지 않는다", () => {
  const queries = [`"${["sk", "ant", ""].join("-")}"`, plants.EMAIL, "m".repeat(40)].map((target) => query({ family: "logs", target, outcome: "partial" }));
  expect(texts({ queries })).toContain(`못 본 것: 조회 3번은 답의 일부만 봤다: ${queries[0]!.target}; [masked:email]; ${queries[2]!.target}`);
});

test("이으면 비밀의 꼴이 되는 조회문은 항목을 나눠 둘 다 읽히게 적는다", () => {
  const targets = ['_msg:"token="', '{namespace="web"} error'];
  expect(texts({ queries: targets.map((target) => query({ family: "logs", target })) }).filter((text) => text.startsWith("본 곳:"))).toEqual(targets.map((target) => `본 곳: 로그 ${target}`));
});

test("자리가 모자라 이은 모델의 줄이 비밀의 꼴이 되면 그 자리만 가리고 결론은 남긴다", () => {
  const observed = ["하나", "둘", "셋", "넷", '로그에 token="', '앱 "web"이 죽는다'];
  const result = build({ text: ["요약: 원인은 A다.", ...observed.map((line) => `관찰: ${line}`)].join("\n") });
  expect([result.summary, result.items.map(({ text }) => text).slice(0, 5)]).toEqual(["원인은 A다.", ["관찰: 하나", "관찰: 둘", "관찰: 셋", "관찰: 넷", '관찰: 로그에 token="[masked:assignment]"web"이 죽는다']]);
});

test("요약을 이은 줄이 비밀의 꼴이 돼도 관찰은 남는다", () => {
  const result = build({ text: '요약: 로그에 token="\n- 앱 "web"이 죽는다\n관찰: 재시작 7번' });
  expect([result.summary, result.items[0]!.text]).toEqual(['로그에 token="[masked:assignment]"web"이 죽는다', "관찰: 재시작 7번"]);
});

test("모델의 글과 조회문을 모두 뺄 때도 본 곳과 못 본 것의 수, 멈춘 까닭은 남는다", () => {
  const pieces = plants.GITHUB_TOKEN.match(/.{1,12}/g)!;
  const target = '{app="web"} password=';
  const result = build({
    text: ["요약: 원인은 설정이다.", ...pieces.map((piece) => `관찰: ${piece}`)].join("\n"),
    queries: [query({ family: "logs", target, outcome: "partial" }), query({ family: "logs", target }), query({ outcome: "failed", code: "no_answer" })],
    stop: "tokens",
  });
  expect(result).toEqual({
    role: "diagnosis",
    outcome: "completed",
    summary: "비밀로 보이는 글이 있어 내지 않음. 조회 3번까지 하고 결론을 내지 못했다.",
    items: [
      { kind: "risk", text: "못 본 것: Kubernetes 상태: 하나도 보지 못했다. 조회 1번이 모두 실패했다(관측 중계가 제때 답하지 않음 1번)." },
      { kind: "risk", text: "못 본 것: 조회 1번은 답의 일부만 봤다." },
      { kind: "risk", text: "멈춘 까닭: 토큰 상한(200000)이 가까워 조회를 멈췄다." },
      { kind: "finding", text: "본 곳: 로그 2번(조회문은 비밀로 보이는 글이 있어 내지 않음)" },
      { kind: "risk", text: "한계: 저장소 선언과는 대조하지 않았다. 지표: 조회하지 않았다." },
    ],
    refs: [],
  });
});

const NO_TEXT = "로그와 메시지의 글은 보지 않았다.";
const SOME_TEXT = "일부 조회에서는 로그와 메시지의 글을 볼 수 없었다.";
const limitOf = (over: Partial<MemoInput>) => texts(over).filter((text) => text.startsWith("한계:"));

test("한계: 글을 볼 수 없던 조회가 있으면 코드가 적고, 글까지 보여 준 조회와 섞였으면 일부라고 적는다", () => {
  const withheld = query({ withheld: true });
  const refused = query({ family: "logs", outcome: "failed", code: "log_text_withheld" });
  const metrics = query({ family: "metrics" });
  const absent = query({ outcome: "absent", code: "not_found" });
  const cases: readonly (readonly [string, readonly QueryRecord[], string | null])[] = [
    ["줄인 모드의 답", [withheld], NO_TEXT],
    ["0건인 줄인 모드의 답", [query({ family: "logs", withheld: true, empty: true })], NO_TEXT],
    ["줄인 모드의 답과 거절", [withheld, refused], NO_TEXT],
    ["모드가 도중에 바뀜", [query(), withheld], SOME_TEXT],
    ["글을 일부 본 뒤 원문이 거절됨", [query({ family: "logs", outcome: "partial" }), refused], SOME_TEXT],
    ["거절만", [refused], NO_TEXT],
    ["거절과 다른 답", [refused, metrics], SOME_TEXT],
    // 없다는 답과 실패로는 글을 봤다고 할 수 없다.
    ["줄인 모드의 답과 대상 없음", [withheld, absent, query({ outcome: "failed", code: "unreachable" })], NO_TEXT],
    // 모드를 알 수 없는 끝에서도 글은 보지 않았다.
    ["대상 없음만", [absent], NO_TEXT],
    ["모두 실패", [query({ outcome: "failed", code: "unreachable" })], NO_TEXT],
    ["조회 없음", [], NO_TEXT],
    ["글까지 보여 준 답", [query(), query({ family: "logs", outcome: "partial" }), metrics], null],
  ];
  for (const [label, queries, written] of cases) expect([label, limitOf({ queries }).map((text) => [NO_TEXT, SOME_TEXT].filter((line) => text.includes(line)))]).toEqual([label, [written === null ? [] : [written]]]);
  expect(limitOf({ queries: [query(), query({ family: "logs" }), metrics] })).toEqual(["한계: 저장소 선언과는 대조하지 않았다."]);
});

test("한계: 모델이 가려진 글을 근거로 적거나, 글이 없다고 적거나, 메모가 넘치거나, 모델의 글을 다 빼도 남는다", () => {
  const queries = [query({ withheld: true }), query({ family: "logs", outcome: "failed", code: "log_text_withheld" })];
  const long = "가".repeat(5_000);
  const pieces = plants.GITHUB_TOKEN.match(/.{1,12}/g)!;
  const memos = [
    "요약: 종료 메시지가 [withheld]이므로 원인은 설정 오류다.",
    "요약: 오류 메시지가 없다. 앱은 정상이다.\n관찰: 로그가 없다.",
    ["요약", "관찰", "추정", "못 본 것", "다음"].flatMap((label) => Array.from({ length: 9 }, () => `${label}: ${long}`)).join("\n"),
    ["요약: 원인은 설정이다.", ...pieces.map((piece) => `관찰: ${piece}`)].join("\n"),
    "",
  ];
  for (const text of memos) {
    const result = build({ text, queries: [...queries, ...Array.from({ length: 40 }, (_, at) => query({ outcome: "partial", withheld: true, target: long + at }))], stop: "queries", complete: text !== "" });
    expect([text.slice(0, 30), parseResult(result, "result").items.at(-1)!.text.startsWith(`한계: 저장소 선언과는 대조하지 않았다. ${NO_TEXT}`)]).toEqual([text.slice(0, 30), true]);
    expect(result.items.some((item) => item.text.startsWith("못 본 것: 로그의 글은 보지 않게 되어 있다."))).toBe(true);
  }
});
