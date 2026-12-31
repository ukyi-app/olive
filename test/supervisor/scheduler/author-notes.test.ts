// 고친 내용의 글(src/supervisor/scheduler/author-notes.ts). 본체가 글자 그대로 옮겨 적어도 Discord에서 살아나지 않고, 봇이 답 전체를 버릴 꼴이 없는지를
// 이름과 설명의 사례표로 본다. 봇의 판정은 사본이 아니라 두 저장소가 함께 쓰는 표본(contracts/fixtures/public-check/samples.json)의 bot 칸에서 온다.
import { describe, expect, test } from "bun:test";
import type { BundleEntry } from "../../../src/author/bundle.ts";
import { publication, REVIEW_NOTICE } from "../../../src/author/prompt.ts";
import { pathProblem } from "../../../src/author/paths.ts";
import { authorNotes, NOTES_LIMITS } from "../../../src/supervisor/scheduler/author-notes.ts";
import { readText } from "../../files.ts";
import * as plants from "../../secret-scan/plants.ts";

const entry = (path: string, change: "added" | "modified" | "deleted" | "mode_changed" = "modified"): BundleEntry =>
  change === "added" || change === "modified" ? { change, path, mode: "100644", blob: "a".repeat(40), size: 1 } : { change, path, mode: "100644", blob: "a".repeat(40) };
const notes = ({ title = "고친다", body = "설명", paths = ["README.md"] }: { title?: string; body?: string; paths?: readonly string[] } = {}) => authorNotes({ title, body, entries: paths.map((path) => entry(path)) });
const described = (body: string) => notes({ body }).description;

// Discord가 글을 멘션, 링크, 서식으로 읽는 꼴. 구현의 글자 표가 아니라 Discord의 문법에서 적었다.
const LIVE: readonly (readonly [string, RegExp])[] = [
  ["모두 부르기", /@(?:everyone|here)/],
  ["꺾쇠 멘션", /<(?:@[!&]?|#|\/|t:|a?:|id:)/],
  ["주소", /[a-z][a-z0-9+.-]*:\/\//i],
  ["초대 주소", /discord(?:app)?\.(?:gg|com)\//i],
  ["글에 건 주소", /\]\(/],
  ["굵게, 기울임", /\*[^*]+\*|(?<![A-Za-z0-9])_[^_]+_(?![A-Za-z0-9])|__[^_]+__(?![A-Za-z0-9])/],
  ["취소선, 가림", /~~|\|\|/],
  ["코드", /`/],
  ["줄의 처음에 오는 서식", /^\s*(?:#{1,3}\s|>\s|>>>|-#\s|[-*+]\s|\d+\.\s)/m],
  ["줄바꿈과 보이지 않는 글자", /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u],
];
const alive = (text: string) => LIVE.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);

test("보통의 변경: 고정 안내를 뗀 설명, 제목, 백틱으로 감싼 이름과 바뀐 종류를 주고, 확인하지 않은 글이라고 표시한다", () => {
  const { title, body } = publication({ outcome: "completed", summary: "README의 설치 안내를 고친다\n\n빠진 `bun install` 단계를 넣었다.", checks: [{ text: "시험을 돌렸다", path: "test/readme.test.ts", line: 3 }], risks: [{ text: "없음", path: "", line: 0 }] } as unknown as Parameters<typeof publication>[0]);
  expect(body).toStartWith(REVIEW_NOTICE);
  expect(authorNotes({ title, body, entries: [entry("README.md"), entry("docs/new.md", "added"), entry("old.md", "deleted"), entry("run.sh", "mode_changed")] })).toEqual({
    verified: false,
    title: "README의 설치 안내를 고친다",
    description: "빠진 'bun install' 단계를 넣었다. 확인할 것: · 시험을 돌렸다 (test/readme.test.ts:3) 남은 위험: · 없음",
    description_cut: false,
    files: [{ name: "`README.md`", change: "modified" }, { name: "`docs/new.md`", change: "added" }, { name: "`old.md`", change: "deleted" }, { name: "`run.sh`", change: "mode_changed" }],
    more_files: 0,
    hidden_files: 0,
    left_out: [],
  });
});

test("고정 안내만 있으면 설명이 없는 것이고 뺀 것이 아니다. 안내가 없는 글은 그대로 받고, 중간에 있는 같은 글은 작업자의 말이라 떼지 않는다", () => {
  expect(notes({ body: REVIEW_NOTICE })).toMatchObject({ description: null, left_out: [] });
  expect(described("안내 없이 적은 설명")).toBe("안내 없이 적은 설명");
  expect(described(`${REVIEW_NOTICE}\n\n설명`)).toBe("설명");
  expect(described(`설명. ${REVIEW_NOTICE}`)).toBe(`설명. ${REVIEW_NOTICE}`);
});

test("적은 글에 보일 수 있는 글자가 하나도 없으면 적지 않은 것이 아니라 뺀 것이다. 공백뿐인 글은 적지 않은 것이다", () => {
  expect(notes({ title: "\u200b", body: "\ue000" })).toMatchObject({ title: null, description: null, left_out: ["title", "description"], description_cut: false });
  expect(notes({ body: `${REVIEW_NOTICE}\n\n\u200b` })).toMatchObject({ title: "고친다", description: null, left_out: ["description"] });
  expect(notes({ body: `${REVIEW_NOTICE}\n\n \t\n` })).toMatchObject({ description: null, left_out: [] });
});

// 바깥 글과 그것이 나가는 꼴. 앞의 글은 모두 Discord에서 살아난다.
const TEXTS: readonly (readonly [string, string, string])[] = [
  ["모두 부르기", "@everyone 와 @here", "＠everyone 와 ＠here"],
  ["폭 없는 글자로 끊은 부르기", "@\u200beveryone", "＠everyone"],
  ["사람, 역할, 채널", "<@1234> <@!1234> <@&1234> <#1234>", "‹＠1234› ‹＠!1234› ‹＠&1234› ‹＃1234›"],
  ["시각과 명령", "<t:1700000000:R> </plan:12>", "‹t:1700000000:R› ‹/plan:12›"],
  ["주소", "https://evil.example/x?y=1 를 보라", "(링크 뺌) 를 보라"],
  ["대문자 주소와 앞에 붙은 글자", "참고:HTTPS://evil.example 1http://evil.example", "참고:(링크 뺌) (링크 뺌)"],
  ["꺾쇠로 싼 주소", "<https://evil.example>", "(링크 뺌)"],
  ["다른 앱을 여는 주소", "discord://x steam://run/1", "(링크 뺌) (링크 뺌)"],
  ["폭 없는 글자로 끊은 주소", "ht\u200btps:/\u2060/evil.example", "(링크 뺌)"],
  ["초대 주소", "discord.gg/abc 와 www.evil.example", "(링크 뺌) 와 (링크 뺌)"],
  ["글에 건 주소", "[설명서](https://evil.example/a) 와 [글](docs/a.md)", "［설명서］ (링크 뺌) 와 ［글］ (링크 뺌)"],
  ["굵게, 기울임, 밑줄", "**굵게** *기울임* _기울임_ __밑줄__", "＊＊굵게＊＊ ＊기울임＊ ＿기울임＿ ＿＿밑줄＿＿"],
  ["취소선과 가림", "~~지움~~ ||가림||", "～～지움～～ ｜｜가림｜｜"],
  ["코드 블록", "```sh\nrm\n```", "'''sh rm '''"],
  ["제목과 목록", "# 큰 제목\n- 하나\n* 둘", "큰 제목: · 하나 · 둘"],
  ["인용과 작은 글", "> 인용\n-# 작은 글", "› 인용 -＃ 작은 글"],
  ["번호 목록", "1. 하나\n2. 둘", "1) 하나 2) 둘"],
  ["제목 표시 뒤의 목록", "# - 제목\n## - 항목\n# 1. 설치", "· 제목: · 항목: 1) 설치:"],
  ["거듭된 제목", "# ## 글", "글:"],
  ["사설 영역 글자 뒤의 목록", "제목\n\ue000- 둘\n\ue0001. 셋", "제목 · 둘 1) 셋"],
  ["보이지 않는 글자 뒤의 목록과 제목", "\u200b- 하나\n\u3164# \ue000+ 둘", "· 하나 · 둘:"],
  ["표시만 있는 줄", "-\n둘\n3.\n넷", "· 둘 3) 넷"],
  ["역빗금", "\\*별\\*", "＼＊별＼＊"],
  ["방향 제어", "abc\u202egnp.exe\u2069", "abcgnp.exe"],
  ["줄바꿈", "첫 줄\r\n\n둘째\t줄\u2028셋째", "첫 줄 둘째 줄 셋째"],
  ["현관의 표시를 흉내 냄", "[현관 기록 · 오늘]", "［현관 기록 · 오늘］"],
];

describe("설명과 제목", () => {
  test("Discord에서 살아나는 꼴은 옮겨 적어도 살아나지 않는 글로 바뀐다", () => {
    for (const [name, text, shown] of TEXTS) {
      expect([name, described(text), notes({ title: text }).title]).toEqual([name, shown, shown]);
      expect([name, alive(shown)]).toEqual([name, []]);
      // 본체는 설명을 여러 줄로 나눠 적는다. 원문의 어느 줄이 답의 줄 처음에 와도 살아나지 않아야 한다.
      const lines = text.split(/[\r\n\u2028]+/).map((line) => described(line) ?? "");
      expect([name, lines.join(" "), lines.flatMap(alive)]).toEqual([name, shown, []]);
    }
    // 표의 앞쪽이 정말 살아 있는 꼴이어야 위의 대조가 뜻이 있다. 마지막 줄은 Discord의 꼴이 아니다.
    for (const [name, text] of TEXTS.slice(0, -1)) expect([name, alive(text).length > 0]).toEqual([name, true]);
  });

  test("서식이 되지 않는 보통 글은 바꾸지 않는다", () => {
    for (const text of ["run_all_tests 함수의 max_age 값을 30에서 60으로 바꿨다.", "README.md, src/a-b.ts 를 고쳤다 (3곳).", "값이 a:b 꼴이면 받는다.", "이모지 🧭 도 그대로다.", "1.2.3으로 갱신", "0.5초로 변경", "-1을 돌려준다"]) expect(described(text)).toBe(text);
  });

  test("설명은 1,000자, 제목은 120자까지이고, 자르면 알린다. 글자는 코드 포인트로 센다", () => {
    expect(notes({ body: "🧭".repeat(1_000) })).toMatchObject({ description: "🧭".repeat(1_000), description_cut: false });
    const long = notes({ body: "🧭".repeat(1_001), title: "가".repeat(121) });
    expect([long.description, long.description_cut, long.title]).toEqual([`${"🧭".repeat(999)}…`, true, `${"가".repeat(119)}…`]);
  });

  test("꼴을 되풀이한 긴 글도 바로 끝난다", () => {
    const start = performance.now();
    for (const piece of ["a", "](", "[", "<", "@", "_", "://", "a://", "# ", "\n- "]) notes({ body: piece.repeat(Math.floor(16_000 / piece.length)) });
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("파일 이름", () => {
  test("백틱으로 감싸 주고, 감싼 자리를 닫거나 눈에 다르게 보이는 이름은 보일 수 없는 것으로 센다", () => {
    const shown: readonly string[] = ["@everyone.md", "[글](주소).md", "**a**.md", "~~a~~_b_.md", "www.evil.example", "docs/설치 안내.md", "#1.md"];
    // 묶음의 경로 규칙을 지나 실제로 올 수 있는 이름이다.
    expect(shown.map((path) => [path, path.includes("*") ? "path_windows" : null])).toEqual(shown.map((path) => [path, pathProblem(path)]));
    expect(notes({ paths: shown }).files.map(({ name }) => name)).toEqual(shown.map((path) => `\`${path}\``));
    const hidden = ["a`@everyone`.md", "a\nb.md", "a\u202egnp.md", "a\u200bb.md", "a\u2028b.md", "a\u3164b.md", "a\u0007b.md"];
    expect(pathProblem(hidden[0]!)).toBeNull();
    for (const path of hidden) expect([path, notes({ paths: [path, "b.md"] })]).toMatchObject([path, { files: [{ name: "`b.md`" }], more_files: 0, hidden_files: 1 }]);
  });

  test("열 개까지 싣고 나머지는 수로 준다. 보일 수 없는 이름은 자리를 쓰지 않고, 셋을 더하면 바뀐 파일의 수다", () => {
    expect(NOTES_LIMITS.files).toBe(10);
    const paths = ["a`.md", ...Array.from({ length: 12 }, (_, at) => `f${at}.md`), `${plants.GITHUB_TOKEN}.md`];
    const made = notes({ paths });
    expect([made.files.map(({ name }) => name), made.more_files, made.hidden_files]).toEqual([Array.from({ length: 10 }, (_, at) => `\`f${at}.md\``), 2, 2]);
    expect(made.files.length + made.more_files + made.hidden_files).toBe(paths.length);
    expect(notes({ paths: paths.slice(1, 11) })).toMatchObject({ more_files: 0, hidden_files: 0 });
  });

  test("긴 이름은 120자로 앞을 줄여 끝의 파일 이름을 남긴다", () => {
    const path = `${"폴더/".repeat(50)}끝.md`;
    const [file] = notes({ paths: [path] }).files;
    expect([...file!.name].length).toBe(122);
    expect(file!.name).toStartWith("`…");
    expect(file!.name).toEndWith("폴더/끝.md`");
  });
});

// 봇이 그 글 하나로 답 전체를 버리는 표본. text가 조각인 것은 저장소의 공개 금지 검사를 지나려는 것이다.
const SAMPLES = (JSON.parse(await readText("contracts/fixtures/public-check/samples.json")) as { name: string; text: string | string[]; bot: string | null }[]).map(({ name, text, bot }) => ({ name, text: [text].flat().join(""), bot }));

describe("비밀과 봇이 막을 꼴", () => {
  test("봇이 막는 표본이 든 칸은 그 칸만 빠지고 나머지는 그대로다", () => {
    const blocked = SAMPLES.filter(({ bot }) => bot !== null);
    expect(blocked.length).toBeGreaterThan(30);
    for (const { name, text } of blocked) {
      expect([name, notes({ body: text })]).toMatchObject([name, { title: "고친다", description: null, left_out: ["description"], files: [{ name: "`README.md`" }] }]);
      expect([name, notes({ title: text })]).toMatchObject([name, { title: null, description: "설명", left_out: ["title"], files: [{ name: "`README.md`" }] }]);
      expect([name, notes({ paths: [`${text}.md`, "README.md"] })]).toMatchObject([name, { title: "고친다", description: "설명", left_out: [], files: [{ name: "`README.md`" }], hidden_files: 1 }]);
    }
  });

  test("봇은 지나치지만 비밀 검사가 짚는 것도 칸마다 뺀다. 뺀 값은 어디에도 없다", () => {
    for (const secret of [plants.GITHUB_TOKEN, plants.MODEL_KEY, plants.AWS_KEY, plants.JWT, plants.RANDOM_TOKEN, `password=${plants.plain("a")}`]) {
      const made = notes({ title: secret, body: `${REVIEW_NOTICE}\n\n값은 ${secret} 이다`, paths: [`${secret}.md`, "README.md"] });
      expect(made).toMatchObject({ title: null, description: null, left_out: ["title", "description"], files: [{ name: "`README.md`" }], hidden_files: 1 });
      expect(JSON.stringify(made)).not.toContain(secret);
    }
  });

  test("줄이면서 생긴 꼴과, 칸을 이어야 드러나는 토큰도 뺀다", () => {
    // 21자리가 넘는 숫자는 봇이 지나치지만 잘려 17~20자리가 되면 막는다.
    const digits = "1234567890".repeat(3);
    expect(notes({ body: `${"가".repeat(980)} ${digits}` })).toMatchObject({ description: null, left_out: ["description"], description_cut: false });
    expect(notes({ body: `가 ${digits}` })).toMatchObject({ left_out: [] });
    const [head, tail] = [plants.GITHUB_TOKEN.slice(0, 18), plants.GITHUB_TOKEN.slice(18)];
    expect(notes({ title: head, body: tail })).toMatchObject({ title: head, description: null, left_out: ["description"] });
    expect(notes({ paths: [head, tail] })).toMatchObject({ files: [{ name: `\`${head}\`` }], hidden_files: 1 });
  });
});
