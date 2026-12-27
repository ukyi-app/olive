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

test("번호 뒤에 어떤 문자 체계의 숫자가 붙거나, 글자가 아닌 것을 사이에 두고 이어지면 앞의 번호로 읽지 않는다", () => {
  const points = Array.from({ length: 0x110000 }, (_, at) => at).filter((at) => at < 0xd800 || at > 0xdfff).map((at) => String.fromCodePoint(at));
  const digits = points.filter((char) => /\p{N}/u.test(char));
  // 한글 채움 문자처럼 보이지 않는 글자는 글자로 분류돼 있어도 사이를 띄운 것이다.
  const gaps = points.filter((char) => /[\p{Z}\p{P}\p{S}\p{M}\p{Cc}\p{Cf}]|\p{Default_Ignorable_Code_Point}/u.test(char));
  expect([digits.length > 1_500, gaps.length > 8_000, ["３", "٣", "Ⅻ", "²"].every((char) => digits.includes(char)), [" ", "\u00a0", "\u2009", "\u202f", "\u200b", "\u3164", ",", "·"].every((char) => gaps.includes(char))]).toEqual([true, true, true, true]);
  const misread = (said: string) => [1, 12].some((number) => namesPull(sourceOf(said), NAME, number));
  for (const head of [`${NAME}#`, LINK.slice(0, -2)]) {
    expect(digits.filter((char) => misread(`${head}12${char} 봐 줘`) || misread(`${head}12, ${char}`) || (char !== "2" && misread(`${head}1${char}`))).slice(0, 9)).toEqual([]);
    expect(gaps.filter((char) => misread(`${head}12${char}3 봐 줘`) || misread(`${head}12${char} ٣`)).slice(0, 9)).toEqual([]);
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
