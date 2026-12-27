// 관리자의 말에서 PR 하나를 읽는 규칙(src/supervisor/frontdoor/named-pull.ts)과, 견준 뒤에만 현관에 묻는 차례(pull-request.ts의 readAskedPull).
import { expect, test } from "bun:test";
import { namesPull } from "../../../src/supervisor/frontdoor/named-pull.ts";
import { readAskedPull } from "../../../src/supervisor/frontdoor/pull-request.ts";

const [NAME, LINK] = ["example-org/example-app", "https://github.com/example-org/example-app/pull/12"];
// 12번이 들어 있지만 12번 하나로 정할 수 없는 말.
const GLUED = [`${NAME}#12,345`, `${NAME}#12\u202f345`, `${NAME}#12３`, `${LINK}３`, `${NAME}#11~${LINK}`, `http://example.com/other/app/pull/11?next=${LINK}`];
const sourceOf = (request: string, quoted: string[] = []) => new TextEncoder().encode(JSON.stringify({ v: 1, request, quoted }));

test("링크와 이름#번호로 적은 PR 하나를 읽는다: 붙은 조사, 괄호, 강조, 문장 부호, 링크의 뒷부분, 대소문자는 상관없다", () => {
  for (const said of [
    LINK, `${LINK}를 리뷰해 줘`, `<${LINK}> 봐 줘`, `[PR](${LINK}) 리뷰`, `${LINK}/files 리뷰`, `${LINK}?w=1#discussion_r5 리뷰`, `이거 리뷰해 줘: ${LINK}.`, `PR:${LINK}`, `**${LINK}** 리뷰`, `${LINK}, 그리고 이것도 봐 줘`, `${NAME}#12, 그리고 이것도 봐 줘`, `${NAME}#12 (급함)`, `${NAME}#12를 3번 파일만`, `2번째: ${NAME}#12`,
    `${NAME}#12`, `${NAME}#12를 리뷰해 줘`, `**${NAME}#12** 리뷰해 줘!`, `PR:${NAME}#12`, "Example-Org/Example-App#12 리뷰", `${NAME}#12 (${LINK}) 리뷰`,
    `${NAME}#12 리뷰해 줘. 배경은 https://example.com/docs/a 와 https://github.com/${NAME}/issues/3 이야`,
  ]) expect([said, namesPull(sourceOf(said), NAME, 12)]).toEqual([said, true]);
});

test("다른 PR, 저장소 없는 번호, 둘 이상, 읽을 수 없는 PR 표기는 받지 않는다. 옮겨 온 글은 세지 않는다", () => {
  for (const said of [
    "", "12번 리뷰해 줘", "#12 리뷰해 줘", "example-app#12 리뷰해 줘", `${NAME}#13`, `${NAME}#120`, "example-org/other#12", "other/example-app#12",
    `${NAME}#12랑 ${NAME}#13`, `${LINK} 말고 https://github.com/${NAME}/pull/13`,
    `${NAME}#012`, `${NAME}#12-13`, `x/${NAME}#12`, `https://github.com/${NAME}/pull/new`,
    `https://example.com/${NAME}/pull/12`, `https://github.com@example.com/${NAME}/pull/12`, `https://github.com.example.com/${NAME}/pull/12`, `https://a:b@github.com/${NAME}/pull/12`, `http://github.com/${NAME}/pull/12`, `github.com/${NAME}/pull/12`,
    // 읽을 수 없는 표기를 빼고 나머지로 정하지 않는다.
    `${NAME}#12 말고 https://example.com/${NAME}/pull/13`, `${NAME}#12 말고 github.com/${NAME}/pull/13`,
    // 번호 뒤에 붙은 숫자, 링크 앞에 붙은 다른 표기, 링크 안의 링크도 버리지 않는다.
    ...GLUED, `${NAME}#12:345`, `${NAME}#12·13`, `${LINK},345`, `${LINK}, 1,200줄쯤 돼`, `${NAME}#12 3번 파일만`, `${NAME}#13３ 말고 ${NAME}#12`, `${NAME}#１３ 말고 ${NAME}#12`, `${NAME}# 13 말고 ${NAME}#12`, `１${NAME}#12`, `１${LINK}`, `#11:${LINK}`, `github.com/${NAME}/pull/11~${LINK}`, `${LINK}?next=https://github.com/${NAME}/pull/13`,
  ]) expect([said, namesPull(sourceOf(said), NAME, 12)]).toEqual([said, false]);
  expect(namesPull(sourceOf("이거 리뷰해 줘", [LINK]), NAME, 12)).toBe(false);
  expect(namesPull(sourceOf(LINK, [`https://github.com/${NAME}/pull/13`]), NAME, 12)).toBe(true);
});

// 봇의 시험과 같은 표본이어야 한다. 두 쪽이 다르게 읽으면 리뷰를 마치고도 PR에 달리지 않는다.
const SHORT = `${NAME}#12`;
const AFTER = ["\uff13", "\u202f", "\u00a0", "\u2009", "\u3164", "\u200b", "\u02bc", "\u02b9", "\u2019", "\u0301", "\u0663", "\u4e09", "\u{1f600}"];

test("두 저장소가 함께 쓰는 표본: 받을 꼴로 적은 말은 12번이고 나머지는 되묻는다", () => {
  const read = [
    ...[" 리뷰해 줘", "를 리뷰해 줘", ", 그리고 이것도 봐 줘", " (급함)", "를 3번 파일만", "", "."].map((after) => SHORT + after), `**${SHORT}** 봐 줘`,
    ...[" 봐 줘", "/files", "?w=1#discussion_r5", "를"].map((after) => LINK + after), `<${LINK}>`, `[글](${LINK})`,
  ];
  const at = (path: string) => `https://github.com/${NAME}/pull/${path}`;
  const asked = [
    ...[",345", " 345", " 3번 파일만", "\n1. 검토", ...AFTER, ...AFTER.map((char) => ` ${char}`)].map((after) => SHORT + after),
    ...["１２", " 12", "012"].map((digits) => `${NAME}#${digits}`),
    ...["tmp/../12", "tmp/../12\uff13", "tmp/../12\u202f", "./12", "/12", "%31%32"].map(at),
    ...["\uff11", "\u0430"].flatMap((before) => [before + SHORT, before + LINK]),
  ];
  for (const [said, expected] of [...read.map((said) => [said, true] as const), ...asked.map((said) => [said, false] as const)]) expect([said, namesPull(sourceOf(said), NAME, 12)]).toEqual([said, expected]);
});

test("링크는 원문에 적힌 그대로 그 PR을 열 때만 받는다. 번호 뒤에 바로 붙은 영문자와 숫자로 시작하는 질의도 되묻는다", () => {
  for (const said of [
    ...["/files/../../13", "/files\\..\\..\\13", "/files/%2e%2e/%2e%2e/13", "/files/..", "/.", "//files", "/files３", "/files 3번 파일만", "/files,\u202f", "#13", "?345", "?w=1#5", "O3", "abc"].map((after) => LINK + after), `${SHORT}O3`,
    LINK.replace("https", "HTTPS"), LINK.replace("pull", "PULL"), LINK.replace(".com", ".com:443"), LINK.replace(".com", ".com."), LINK.replace("example-app", "%65xample-app"), LINK.replace("example-org/", "example-org/../example-org/"),
    // 읽지 못한 표기는 전각으로 적혀 있어도 그것만 빼지 않는다.
    ...["＃13", "#\u316413", "#ʼ13", "／pull／13", "/pull/new"].map((other) => `${NAME}${other} 말고 ${SHORT}`), `# 1. 검토\n${SHORT}`,
    // 밑줄은 이름의 글자이기도 하다.
    `a_${SHORT}`, `\u0430_${SHORT}`, `~${SHORT}`,
  ]) expect([said, namesPull(sourceOf(said), NAME, 12)]).toEqual([said, false]);
  for (const said of [LINK.replace("github", "GitHub"), `_${LINK}_`, `__${SHORT}__`, `[${LINK}](${LINK})`, `${LINK}/files\r\n봐 줘`, `${LINK}/commits/a1b2 봐 줘`, `${SHORT}\n# 배경`]) expect([said, namesPull(sourceOf(said), NAME, 12)]).toEqual([said, true]);
});

test("유니코드의 글자 하나를 번호 바로 뒤, 한 칸 뒤, 표기 바로 앞에 넣으면 정한 글자에서만 12번으로 읽는다", () => {
  const between = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => String.fromCodePoint(from + at));
  const [hangul, letters, spaces] = [between(0xac00, 0xd7a3), [...between(0x41, 0x5a), ...between(0x61, 0x7a)], [" ", "\t", "\n", "\r"]];
  const marks = [...between(0x21, 0x2f), ...between(0x3a, 0x40), ...between(0x5b, 0x60), ...between(0x7b, 0x7e)];
  const front = [...spaces, ...hangul, ..."([<\"'`*_,:;"];
  const places: [string, (char: string) => string, string[]][] = [
    ["짧은 표기의 바로 뒤", (char) => `${SHORT}${char}`, [...spaces, ...marks, ...hangul]],
    // 퍼센트 부호가 든 링크는 받지 않는다.
    ["링크의 바로 뒤", (char) => `${LINK}${char}`, [...spaces, ...marks.filter((char) => char !== "%"), ...hangul]],
    ["짧은 표기의 한 칸 뒤", (char) => `${SHORT} ${char}`, [...spaces, ...marks, ...hangul, ...letters]],
    ["링크의 한 칸 뒤", (char) => `${LINK} ${char}`, [...spaces, ...marks, ...hangul, ...letters]],
    ["짧은 표기의 바로 앞", (char) => char + SHORT, front],
    ["링크의 바로 앞", (char) => char + LINK, front],
  ];
  // BMP 밖은 숫자 전부와 나머지의 일부만 본다: 110만 자를 여섯 자리에 모두 넣으면 20초가 넘는다.
  const points = [...between(0, 0xd7ff), ...between(0xe000, 0xffff), ...between(0x10000, 0x10ffff).filter((char, at) => at % 61 === 0 || /\p{N}/u.test(char))];
  for (const [place, said, expected] of places) {
    const allowed = new Set(expected);
    expect([place, points.filter((char) => namesPull(sourceOf(said(char)), NAME, 12) !== allowed.has(char)).slice(0, 9)]).toEqual([place, []]);
  }
});

test("견준 뒤에만 현관에 묻고 남은 시간만 쓴다. 원문은 어느 길에서나 지운다", async () => {
  const pull = { state: "pinned", repository_id: 7, draft: false, base: { commit: "a".repeat(40), tree: "b".repeat(40) }, head: { commit: "c".repeat(40), tree: "d".repeat(40) } } as const;
  const go = async (said: string | null, spentMs = 400) => {
    const asked: unknown[] = [];
    const bytes = said === null ? null : sourceOf(said);
    let at = 0;
    const read = await readAskedPull({
      source: { read: async (job, options) => (asked.push(["source", job, options?.deadlineMs]), (at += spentMs), bytes === null ? { kind: "rejected" } : { kind: "complete", bytes }) },
      link: () => ({ lookupPullRequest: async (repository, number, options) => (asked.push(["pull", repository, number, options?.waitMs]), { answered: true, pull }) }),
      elapsed: () => at,
    }, "job", NAME, 12, { waitMs: 1_000 });
    return { read, asked, wiped: bytes === null || bytes.every((byte) => byte === 0) };
  };
  const source = ["source", "job", 1_000];
  expect(await go(LINK)).toMatchObject({ read: { kind: "pinned", request: { repository: NAME, number: 12, repository_id: 7 } }, asked: [source, ["pull", NAME, 12, 600]], wiped: true });
  expect(await go(`${NAME}#13`)).toEqual({ read: { kind: "not_named" }, asked: [source], wiped: true });
  for (const said of GLUED) expect([said, await go(`${said} 리뷰해 줘`)]).toEqual([said, { read: { kind: "not_named" }, asked: [source], wiped: true }]);
  expect(await go(null)).toEqual({ read: { kind: "unknown", cause: "source_unread" }, asked: [source], wiped: true });
  expect(await go(LINK, 1_000)).toEqual({ read: { kind: "unknown", cause: "timeout" }, asked: [source], wiped: true });
});
