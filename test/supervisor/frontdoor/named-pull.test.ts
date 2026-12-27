// 관리자의 말에서 PR 하나를 읽는 규칙(src/supervisor/frontdoor/named-pull.ts)과, 견준 뒤에만 현관에 묻는 차례(pull-request.ts의 readAskedPull).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_REPOSITORY } from "../../../src/contract/v2/index.ts";
import { type NamedPull, readNamedPull } from "../../../src/supervisor/frontdoor/named-pull.ts";
import { namesPull, readAskedPull } from "../../../src/supervisor/frontdoor/pull-request.ts";

const ROOT = join(import.meta.dir, "../../..");
const [NAME, LINK] = ["example-org/example-app", "https://github.com/example-org/example-app/pull/12"];
const SHORT = `${NAME}#12`;
const sourceOf = (request: string, quoted: string[] = []) => new TextEncoder().encode(JSON.stringify({ v: 1, request, quoted }));

// 봇의 저장소도 같은 파일을 쓴다. 답은 규칙(src/supervisor/runtime/pull-assign.md "읽는 PR 표기")에서 정하고, 이 코드의 출력을 붙이지 않는다.
const SAMPLES = JSON.parse(readFileSync(join(ROOT, "test/fixtures/named-pull.json"), "utf8")) as { readonly said: string; readonly read: NamedPull }[];

test("두 저장소가 함께 쓰는 표본: 말마다 정한 PR 하나, 없음, 되물음 가운데 하나로 읽는다", () => {
  expect(new Set(SAMPLES.map(({ read }) => read.state))).toEqual(new Set(["one", "none", "unclear"]));
  for (const { said, read } of SAMPLES) expect([said, readNamedPull(said)]).toEqual([said, read]);
});

test("봇이 그대로 복사해 쓸 수 있게 import와 Bun의 기능이 없고, 받는 저장소 이름은 계약과 같다", () => {
  const code = readFileSync(join(ROOT, "src/supervisor/frontdoor/named-pull.ts"), "utf8");
  expect([new Bun.Transpiler({ loader: "ts" }).scanImports(code), code.match(/\bBun\.|\bimport\.|\brequire\(|^import\b/gm)]).toEqual([[], null]);
  for (const name of [NAME, "a/b", "a-b/c.d_e", "a_b/c", "a.b/c", "a/.", "a/..", "a/...", "a/.github", `${"a".repeat(39)}/b`, `${"a".repeat(40)}/b`, `a/${"b".repeat(100)}`, `a/${"b".repeat(101)}`]) {
    expect([name, readNamedPull(`${name}#12`).state === "one"]).toEqual([name, BASE_REPOSITORY.test(name)]);
  }
});

test("관리자의 말이 가리키는 PR 하나와 인자가 같을 때만 참이다. 이름의 대소문자는 가리지 않고, 옮겨 온 글은 세지 않는다", () => {
  for (const [said, expected] of [[SHORT, true], ["Example-Org/Example-App#12 리뷰", true], [`${NAME}#13`, false], ["example-org/other#12", false], ["other/example-app#12", false], [`${SHORT} 3번 파일만`, false], ["", false]] as const) {
    expect([said, namesPull(sourceOf(said), NAME, 12)]).toEqual([said, expected]);
  }
  expect(namesPull(sourceOf("이거 리뷰해 줘", [LINK]), NAME, 12)).toBe(false);
  expect(namesPull(sourceOf(LINK, [`https://github.com/${NAME}/pull/13`]), NAME, 12)).toBe(true);
});

test("유니코드의 글자 하나를 번호 바로 뒤, 한 칸 뒤, 표기 바로 앞에 넣으면 정한 글자에서만 12번으로 읽는다", () => {
  const between = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => String.fromCodePoint(from + at));
  const [hangul, letters, spaces] = [between(0xac00, 0xd7a3), [...between(0x41, 0x5a), ...between(0x61, 0x7a)], [" ", "\t", "\n", "\r"]];
  const marks = [...between(0x21, 0x2f), ...between(0x3a, 0x40), ...between(0x5b, 0x60), ...between(0x7b, 0x7e)];
  const isTwelve = (text: string) => {
    const read = readNamedPull(text);
    return read.state === "one" && `${read.pull.owner}/${read.pull.repo}#${read.pull.number}` === SHORT;
  };
  const front = [...spaces, ...hangul, ..."([<\"'`*_,:;"];
  const places: [string, (char: string) => string, string[]][] = [
    ["짧은 표기의 바로 뒤", (char) => `${SHORT}${char}`, [...spaces, ...marks, ...hangul]],
    // 퍼센트 부호와 역슬래시가 든 링크, "-"로 이어지는 링크는 받지 않는다.
    ["링크의 바로 뒤", (char) => `${LINK}${char}`, [...spaces, ...marks.filter((char) => !"%\\-".includes(char)), ...hangul]],
    ["짧은 표기의 한 칸 뒤", (char) => `${SHORT} ${char}`, [...spaces, ...marks, ...hangul, ...letters]],
    ["링크의 한 칸 뒤", (char) => `${LINK} ${char}`, [...spaces, ...marks, ...hangul, ...letters]],
    ["짧은 표기의 바로 앞", (char) => char + SHORT, front],
    ["링크의 바로 앞", (char) => char + LINK, front],
  ];
  // BMP 밖은 숫자 전부와 나머지의 일부만 본다: 110만 자를 여섯 자리에 모두 넣으면 20초가 넘는다.
  const points = [...between(0, 0xd7ff), ...between(0xe000, 0xffff), ...between(0x10000, 0x10ffff).filter((char, at) => at % 61 === 0 || /\p{N}/u.test(char))];
  for (const [place, said, expected] of places) {
    const allowed = new Set(expected);
    expect([place, points.filter((char) => isTwelve(said(char)) !== allowed.has(char)).slice(0, 9)]).toEqual([place, []]);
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
  for (const said of [`${NAME}#12,345`, `${SHORT}\u202f345`, `${LINK}\uff13`]) expect([said, await go(`${said} 리뷰해 줘`)]).toEqual([said, { read: { kind: "not_named" }, asked: [source], wiped: true }]);
  expect(await go(null)).toEqual({ read: { kind: "unknown", cause: "source_unread" }, asked: [source], wiped: true });
  expect(await go(LINK, 1_000)).toEqual({ read: { kind: "unknown", cause: "timeout" }, asked: [source], wiped: true });
});
