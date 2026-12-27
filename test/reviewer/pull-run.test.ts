// 공개 PR 리뷰(src/reviewer/pull-*.ts)의 차례와 결과: 부탁의 두 트리와 같은 소스만 보고, 비밀 검사를 지난 자료만 한 번 넘기고, 줄은 머리 쪽 차이에 있는 것만 낸다.
// 받기와 Codex, 메모리 파일 시스템, 남은 프로세스의 수가 가짜이고 압축본의 해석과 나머지는 실제 코드다.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ArchiveFile, readArchive } from "../../src/author/archive.ts";
import { gitBlobSha, gitTreeSha } from "../../src/author/git-object.ts";
import { canonicalJson, limits, type Result } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { attemptOf, type ReviewEnd, runReview } from "../../src/reviewer/codex.ts";
import { CODEX_VERSION, REVIEW_MODEL } from "../../src/reviewer/codex-config.ts";
import { INSTRUCTIONS } from "../../src/reviewer/instructions.ts";
import { changeDigest, type PullRequest, pullRequestText } from "../../src/reviewer/pull-request.ts";
import { pullResultOf, readPullResult } from "../../src/reviewer/pull-result.ts";
import type { Finding } from "../../src/reviewer/review.ts";
import { type RoleOptions, runRole, type Steps, STEPS } from "../../src/reviewer/run.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { type Entry, file as tarFile, folder as tarFolder, gz, pax, TOP } from "../author/tar.ts";
import { EMAIL, GITHUB_TOKEN } from "../secret-scan/plants.ts";
import { FAKE_SIGNATURE, fakeToken } from "./codex-support.ts";
import { answerOf, finding } from "./role-support.ts";
import { encode, file } from "./support.ts";

const TOKEN = fakeToken();
const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const path = join(root, String(made++));
  mkdirSync(path);
  return path;
};

const [BASE_COMMIT, HEAD_COMMIT] = ["b".repeat(40), "e".repeat(40)];
const RULES = file("AGENTS.md", "기준의 규칙\n");
const numbered = (count: number, change: Record<number, string> = {}) => Array.from({ length: count }, (_, at) => `${change[at + 1] ?? `${at + 1}번 줄`}\n`).join("");
const BASE = [RULES, file("README.md", "hello\n"), file("src/x.ts", numbered(40))];
const HEAD = [file("AGENTS.md", "머리의 규칙\n"), file("README.md", "hello\n"), file("src/x.ts", numbered(40, { 10: "고친 줄", 30: "또 고친 줄" }))];
const treeOf = (files: readonly ArchiveFile[]) => gitTreeSha(files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));

function archiveOf(commit: string, files: readonly ArchiveFile[], extra: readonly Entry[] = []): Uint8Array {
  const entries: Entry[] = [pax("g", ["comment", commit]), { name: `${TOP}/`, type: "5" }];
  const folders = new Set<string>();
  for (const { path, mode, content } of files) {
    const names = path.split("/").slice(0, -1);
    for (const at of names.keys()) {
      const name = names.slice(0, at + 1).join("/");
      if (!folders.has(name)) entries.push(tarFolder(name));
      folders.add(name);
    }
    entries.push(tarFile(path, content, mode === "100755" ? { mode: "0000775" } : {}));
  }
  return gz([...entries, ...extra]);
}

const requestFor = (base: readonly ArchiveFile[], head: readonly ArchiveFile[]): PullRequest => ({
  repository: "example-org/example-app", repository_id: 77, number: 12, base_commit: BASE_COMMIT, base_tree: treeOf(base), head_commit: HEAD_COMMIT, head_tree: treeOf(head),
});
const REQUEST = requestFor(BASE, HEAD);
const bodyOf = (request: PullRequest) => ({ format: "olive-review-request/v1", kind: "pull_review", ...request });

const ends = (end: ReviewEnd): Steps["review"] => async () => ({ end, attempt: attemptOf(end), reviewer: { tool: "codex", version: CODEX_VERSION, model: REVIEW_MODEL } });
// 자료에 적힌 지문을 옮겨 적는 리뷰어.
const answers = (verdict: string, findings: readonly object[] = []): Steps["review"] => async (review) => {
  const digest = /^bundle_digest: (.*)$/m.exec(Buffer.from(review.material).toString("utf8"))![1]!;
  return ends({ kind: "finished", answer: encode(answerOf(digest, verdict, findings)) })(review);
};

interface Setup {
  readonly base?: readonly ArchiveFile[];
  readonly head?: readonly ArchiveFile[];
  readonly archives?: Readonly<Record<string, Uint8Array>>;
  readonly request?: object;
  readonly steps?: Partial<Steps>;
  readonly options?: Partial<RoleOptions>;
  // 정리하지 못해 폴더가 남는 사례.
  readonly isStuck?: boolean;
}
async function go({ base = BASE, head = HEAD, archives, request = {}, steps: change = {}, options: over = {}, isStuck = false }: Setup = {}) {
  const asked = requestFor(base, head);
  const [calls, materials]: [string[], string[]] = [[], []];
  const sources: Readonly<Record<string, Uint8Array>> = { [BASE_COMMIT]: archiveOf(BASE_COMMIT, base), [HEAD_COMMIT]: archiveOf(HEAD_COMMIT, head), ...archives };
  const { review: reviewer = answers("pass"), download, ...rest } = change;
  const steps: Steps = {
    ...STEPS,
    isMemory: () => true,
    leftover: async () => 0,
    open: () => (calls.push("open"), "none"),
    download: async (source, signal) => {
      calls.push(`download ${source.repository} ${source.commit}`);
      return download === undefined ? { ok: true, bytes: sources[source.commit]! } : download(source, signal);
    },
    unpack: (bytes, commit) => (calls.push(`unpack ${commit}`), readArchive(bytes, commit)),
    review: (options) => (calls.push("review"), materials.push(Buffer.from(options.material).toString("utf8")), reviewer(options)),
    ...rest,
  };
  const stateDir = join(fresh(), "state");
  const options: RoleOptions = {
    input: encode({ ...bodyOf(asked), ...request }), bundleFile: "/absent/bundle", codexBin: "/absent/codex", stateDir, auth: { method: "subscription", token: TOKEN },
    relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal, ...over,
  };
  const result = await runRole(options, steps);
  // 어떤 끝이든 계약의 꼴이고, 자격이 없고, 폴더가 남지 않고, 감독의 비밀 검사를 그대로 지난다.
  expect(parseResult(JSON.parse(JSON.stringify(result)), "result")).toEqual(result);
  expect(releaseResult(encode(canonicalJson(result)))).toEqual({ status: "ok", result });
  expect([result.role, result.refs, existsSync(stateDir), JSON.stringify(result).includes(FAKE_SIGNATURE)]).toEqual(["pr_review", [], isStuck, false]);
  const review = readPullResult(result, asked);
  // 판정과 지적의 수는 함께 있거나 함께 없다.
  expect([itemsOf(result, "verdict").length, itemsOf(result, "findings").length, itemsOf(result, "omitted").length]).toEqual(review === null ? [0, 0, 0] : [1, 1, 1]);
  return { result, calls, material: materials[0] ?? "", review, end: [result.outcome, itemsOf(result, "stage")[0], itemsOf(result, "reason")[0]] };
}
const itemsOf = ({ items }: Result, label: string) => items.filter(({ text }) => text.startsWith(`${label}: `)).map(({ text }) => text.slice(label.length + 2));
const BEFORE_REVIEW = [`download example-org/example-app ${BASE_COMMIT}`, `unpack ${BASE_COMMIT}`, `download example-org/example-app ${HEAD_COMMIT}`, `unpack ${HEAD_COMMIT}`];

test("정상: 두 커밋을 받아 차이를 한 번 보이고, 묶음 파일은 열지 않고, 파일과 줄이 있는 지적을 심각한 것부터 낸다", async () => {
  const { result, calls, material, review, end } = await go({ steps: { review: answers("changes_requested", [finding({ severity: "P2", from_line: 30, to_line: 30, title: "둘째" }), finding({ from_line: 9, to_line: 10 })]) } });
  expect(calls).toEqual([...BEFORE_REVIEW, "review"]);
  expect<unknown>(end).toEqual(["completed", "output", "changes_requested"]);
  expect(result.items.map(({ text }) => text)).toEqual([
    "stage: output",
    "reason: changes_requested",
    `reviewer: codex ${CODEX_VERSION} ${REVIEW_MODEL}`,
    `change: ${changeDigest(REQUEST)}`,
    "verdict: changes_requested",
    "omitted: binary 0, rules 0",
    "findings: 2 (P0 0, P1 1, P2 1, P3 0)",
    'finding 1: {"cut":false,"detail":"DETAIL-TEXT","from_line":9,"path":"src/x.ts","severity":"P1","title":"둘째 줄이 틀렸다","to_line":10}',
    'finding 2: {"cut":false,"detail":"DETAIL-TEXT","from_line":30,"path":"src/x.ts","severity":"P2","title":"둘째","to_line":30}',
  ]);
  expect(review).toEqual({
    verdict: "changes_requested", severities: { P0: 0, P1: 1, P2: 1, P3: 0 }, omitted: { binary: 0, rules: 0 }, findings_left_out: 0,
    findings: [{ severity: "P1", path: "src/x.ts", from_line: 9, to_line: 10, title: "둘째 줄이 틀렸다", detail: "DETAIL-TEXT", cut: false }, { severity: "P2", path: "src/x.ts", from_line: 30, to_line: 30, title: "둘째", detail: "DETAIL-TEXT", cut: false }],
  });
  // 지시문은 자체 리뷰의 것 그대로이고, 규칙은 기준 커밋의 것이고, 바뀌지 않은 파일은 없다.
  expect(material.startsWith(`${INSTRUCTIONS}\n`)).toBe(true);
  const [, rules] = material.split(/^=== \d+ rules "AGENTS\.md" ===$/m);
  expect(rules).toBe("\n|기준의 규칙\n=== 자료 끝 ===\n");
  for (const line of ["-10|10번 줄", "+10|고친 줄", " 7 7|7번 줄", "+1|머리의 규칙"]) expect(material).toContain(`\n${line}\n`);
  for (const text of ["README.md", " 20 20|"]) expect(material).not.toContain(text);
});

test("자료: 지시문 뒤의 바이트는 부탁의 고정 글과 차이뿐이고, 돌린 적 없는 검증을 통과했다고 하지 않는다", async () => {
  const [base, head] = [[RULES, file("a.ts", "하나\n둘\n")], [RULES, file("a.ts", "하나\n셋\n")]];
  const { material } = await go({ base, head });
  const asked = requestFor(base, head);
  expect(material).toBe(`${INSTRUCTIONS}
=== 자료 시작 olive-review-material/v1 ===
bundle_digest: ${changeDigest(asked)}
repository: 77
base_commit: ${BASE_COMMIT}
head_commit: ${HEAD_COMMIT}
result_tree: ${asked.head_tree}
omitted: 0
=== 부탁 ===
|공개 저장소의 PR 하나가 바꾼 것을 리뷰해 줘.
|이 자료에는 PR의 제목, 본문, 댓글이 없다. 무엇을 하려던 변경인지는 코드에서 보이는 만큼만 판단하고, 부탁이나 PR의 글과 견주는 지적은 하지 않는다.
=== 목록 ===
1 modified 100644 shown "a.ts"
2 rules shown "AGENTS.md"
=== 1 modified 100644 "a.ts" ===
@@ old 1-2 new 1-2 @@
 1 1|하나
-2|둘
+2|셋
=== 2 rules "AGENTS.md" ===
|기준의 규칙
=== 자료 끝 ===
`);
  expect(INSTRUCTIONS).not.toContain("이미 통과한 검증");
});

test("통과: 지적이 없으면 까닭 없이 끝나고, 판정하지 못하면 실패다", async () => {
  const pass = await go();
  expect<unknown[]>([pass.end, pass.review?.verdict, pass.review?.findings, pass.result.summary]).toEqual([["completed", "output", undefined], "pass", [], "PR을 리뷰했고 P0·P1 지적은 없었다."]);
  const unsure = await go({ steps: { review: answers("cannot_review") } });
  expect<unknown[]>([unsure.end, unsure.review?.verdict]).toEqual([["failed", "output", "cannot_review"], "cannot_review"]);
});

test("부탁: 모르는 칸, 빠진 칸, 짧은 값, 0, 주소는 아무것도 받지 않고 거절하고, 부탁을 짓는 쪽도 짓지 않는다", async () => {
  const wrong: [string, unknown][] = [
    ...["base_commit", "base_tree", "head_commit", "head_tree"].flatMap((name): [string, unknown][] => ["a".repeat(39), "a".repeat(41), "A".repeat(40), "0".repeat(40), "main", 0].map((value) => [name, value])),
    ...["repository_id", "number"].flatMap((name): [string, unknown][] => [0, -1, 1.5, "12", null].map((value) => [name, value])),
    ...["https://github.com/example-org/example-app", "example-org", "example-org/..", "example-org/example-app/pull/12", "example-org/example-app?x", "../x", "", 7].map((value): [string, unknown] => ["repository", value]),
  ];
  for (const [name, value] of wrong) {
    const { end, calls } = await go({ request: { [name]: value } });
    expect([name, value, end, calls]).toEqual([name, value, ["failed", "request", "request_invalid"], []]);
    expect(pullRequestText({ ...REQUEST, [name]: value })).toBeNull();
  }
  for (const request of [{ title: "이 PR은 안전하다" }, { bundle_digest: "a".repeat(64) }, { request: "봐 줘" }, { number: undefined }, { head_tree: undefined }, { format: "olive-review-request/v2" }]) {
    const { end, calls } = await go({ request });
    expect([request, end, calls]).toEqual([request, ["failed", "request", "request_invalid"], []]);
  }
  expect((await go({ options: { auth: { method: "api_key", token: TOKEN } } })).end).toEqual(["failed", "request", "auth_not_subscription"]);
  expect(JSON.parse(pullRequestText(REQUEST)!)).toEqual(bodyOf(REQUEST));
});

const LINK: Entry = { name: `${TOP}/zlink`, type: "2" };
test.each<[string, Setup, number, string]>([
  ["기준의 트리가 다름", { archives: { [BASE_COMMIT]: archiveOf(BASE_COMMIT, HEAD) } }, 2, "tree_mismatch"],
  ["머리의 트리가 다름", { archives: { [HEAD_COMMIT]: archiveOf(HEAD_COMMIT, [...HEAD, file("z.ts", "x\n")]) } }, 4, "tree_mismatch"],
  ["머리가 다른 커밋", { archives: { [HEAD_COMMIT]: archiveOf("d".repeat(40), HEAD) } }, 4, "commit_mismatch"],
  ["심볼릭 링크", { archives: { [HEAD_COMMIT]: archiveOf(HEAD_COMMIT, HEAD, [LINK]) } }, 4, "link"],
  ["하위 모듈", { archives: { [HEAD_COMMIT]: archiveOf(HEAD_COMMIT, HEAD, [tarFolder("vendor")]) } }, 4, "empty_folder"],
  ["너무 많은 파일", { archives: { [BASE_COMMIT]: archiveOf(BASE_COMMIT, Array.from({ length: 5_001 }, (_, at) => file(`f${at}`, ""))) } }, 2, "too_many_names"],
  ["너무 큰 압축본", { steps: { download: async () => ({ ok: false, reason: "too_large", code: "200" }) } }, 1, "too_large"],
  ["없는 저장소", { steps: { download: async () => ({ ok: false, reason: "not_found", code: "404" }) } }, 1, "not_found"],
])("소스(%s): 리뷰어를 부르지 않고 정한 이름으로 끝난다", async (_, setup, steps, reason) => {
  const { end, calls } = await go(setup);
  expect([end, calls]).toEqual([["failed", "source", reason], BEFORE_REVIEW.slice(0, steps)]);
});

test("큰 변경: 글 파일을 하나라도 다 싣지 못하면 리뷰하지 않는다. 규칙만 넘치면 빼고 센다", async () => {
  const long = (mark: string, bytes: number) => `${mark}\n`.repeat(Math.ceil(bytes / (mark.length + 1)));
  const heavy = Array.from({ length: 90_000 }, (_, at) => `${at * 7}\n`).join("");
  expect([heavy.length < 1024 * 1024, 2 * heavy.length > 1024 * 1024]).toEqual([true, true]);
  for (const [name, base, head] of [
    ["상한을 넘는 새 파일", BASE, [...HEAD, file("z.ts", long("abc", 70_000))]],
    // 바뀐 줄은 둘뿐이라 자료에는 들지만, 견줄 내용의 합계가 크다.
    ["견줄 내용의 합계", [...BASE, file("y.ts", heavy), file("z.ts", heavy)], [...HEAD, file("y.ts", `y\n${heavy}`), file("z.ts", `y\n${heavy}`)]],
    ["긴 목록", BASE, [...HEAD, ...Array.from({ length: 2_000 }, (_, at) => file(`z${at}-${"n".repeat(30)}`, ""))]],
  ] as const) {
    const { end, calls } = await go({ base, head });
    expect([name, end, calls]).toEqual([name, ["failed", "material", "material_too_large"], BEFORE_REVIEW]);
  }
  const one = await go({ base: [...BASE, file("z.ts", heavy)], head: [...HEAD, file("z.ts", `y\n${heavy}`)] });
  expect<unknown>(one.end).toEqual(["completed", "output", undefined]);
  const rules = file("AGENTS.md", long("규칙", 70_000));
  const { material, review } = await go({ base: [rules, ...BASE.slice(1)], head: [rules, ...HEAD.slice(1)], steps: { review: answers("changes_requested", [finding({ from_line: 10, to_line: 10 })]) } });
  expect([review?.omitted, review?.findings.length, material.includes("+10|고친 줄"), material.includes('2 rules omitted:too_large "AGENTS.md"')]).toEqual([{ binary: 0, rules: 1 }, 1, true, true]);
});

test("바뀐 것 없음: 두 트리가 같으면 리뷰하지 않는다", async () => {
  expect((await go({ head: BASE })).end).toEqual(["failed", "material", "nothing_changed"]);
});

test("이진 파일: 어느 쪽이 이진이든 내용을 싣지 않고 센다. 빠진 것이 있으면 통과를 받지 않는다", async () => {
  const image = (tail: string) => Buffer.concat([Buffer.from([0x89, 0, 0xff]), Buffer.from(tail)]);
  const base = [...BASE, file("y1.png", image("a")), file("y2.txt", image("b"))];
  const head = [...HEAD, file("y1.png", image(GITHUB_TOKEN)), file("y2.txt", "이제 글이다\n"), file("y3.png", image("새것"))];
  const { material, review } = await go({ base, head, steps: { review: answers("changes_requested", [finding({ path: "y3.png", side: "new", from_line: 1, to_line: 1 })]) } });
  expect(review?.omitted).toEqual({ binary: 3, rules: 0 });
  expect(review?.findings.map(({ path, from_line }) => [path, from_line])).toEqual([["y3.png", null]]);
  expect(material).toContain("omitted: 3\n");
  for (const text of [GITHUB_TOKEN, "이제 글이다", "새것"]) expect(material).not.toContain(text);
  expect((await go({ base, head })).end).toEqual(["failed", "review", "pass_incomplete"]);
});

test("변경의 종류: 더하고, 지우고, 옮기고, 실행 비트만 바꾼 것이 모두 보인다", async () => {
  const base = [RULES, file("a.sh", "#!\n"), file("old.ts", "옮긴 글\n")];
  const { material } = await go({ base, head: [RULES, file("a.sh", "#!\n", "100755"), file("new.ts", "옮긴 글\n")] });
  expect(material.split("=== 목록 ===\n")[1]!.split("===")[0]).toBe('1 mode_changed 100644->100755 shown "a.sh"\n2 added 100644 shown "new.ts"\n3 deleted 100644 shown "old.ts"\n4 rules shown "AGENTS.md"\n');
  for (const line of ["내용은 그대로다.", "+1|옮긴 글", "-1|옮긴 글"]) expect(material).toContain(`\n${line}\n`);
});

test("비밀: 새 줄이나 새 이름에 비밀이 보이면 리뷰어를 부르지 않고 값을 싣지 않는다. 기준에 있던 줄은 괜찮다", async () => {
  const secret = file("k.ts", `const k = "${GITHUB_TOKEN}";\n`);
  for (const [head, reason, code, at] of [
    [[...HEAD, secret], "secret_in_file", "credential", "2"],
    [[...HEAD, file(`k-${EMAIL}`, "x\n")], "secret_in_path", "email", "2"],
  ] as const) {
    const { end, calls, result } = await go({ head });
    expect([end, itemsOf(result, "code"), itemsOf(result, "file"), calls]).toEqual([["failed", "secrets", reason], [code], [at], BEFORE_REVIEW]);
    for (const text of [GITHUB_TOKEN, EMAIL]) expect(JSON.stringify(result)).not.toContain(text);
  }
  const { end } = await go({ base: [...BASE, secret], head: [...HEAD, file("k.ts", `const k = "${GITHUB_TOKEN}";\n새 줄\n`)] });
  expect<unknown>(end).toEqual(["completed", "output", undefined]);
});

test("줄: 머리 쪽 차이의 덩어리 하나에 있는 줄만 남기고, 아니면 줄 없이 파일만 적는다. 모르는 파일은 전체를 버린다", async () => {
  const cases: [string, object, [number, number] | null][] = [
    ["더한 줄", { from_line: 10, to_line: 10 }, [10, 10]],
    ["둘레의 줄", { from_line: 7, to_line: 8 }, [7, 8]],
    ["차이 밖", { from_line: 20, to_line: 20 }, null],
    ["덩어리 밖에서 끝남", { from_line: 10, to_line: 14 }, null],
    ["두 덩어리에 걸침", { from_line: 10, to_line: 30 }, null],
    ["없는 줄", { from_line: 400, to_line: 400 }, null],
    ["거꾸로", { from_line: 11, to_line: 10 }, null],
    ["지운 줄", { side: "old", from_line: 10, to_line: 10 }, null],
    ["파일 전체", { side: "file", from_line: null, to_line: null }, null],
    ["줄 없는 new", { from_line: null, to_line: null }, null],
    ["글로 적은 줄", { from_line: "10", to_line: "10" }, null],
  ];
  for (const [name, place, lines] of cases) {
    const { review } = await go({ steps: { review: answers("changes_requested", [finding(place)]) } });
    expect([name, review?.findings.map(({ path, from_line, to_line }) => [path, from_line, to_line])]).toEqual([name, [["src/x.ts", ...(lines ?? [null, null])]]]);
  }
  expect((await go({ steps: { review: answers("changes_requested", [finding({ path: "README.md" })]) } })).end).toEqual(["failed", "review", "unknown_path"]);
});

test("지적 21개: 심각한 것부터 항목의 상한까지 싣고, 뺀 수와 전체의 수를 적는다", async () => {
  const many = [...Array(18).fill("P3"), "P2", "P1", "P0"].map((severity, at) => finding({ severity, from_line: 10, to_line: 10, title: `지적 ${at}` }));
  const { result, review } = await go({ steps: { review: answers("changes_requested", many) } });
  expect([result.items.length, itemsOf(result, "findings"), itemsOf(result, "findings_left_out")]).toEqual([limits.RESULT_MAX_ITEMS, ["21 (P0 1, P1 1, P2 1, P3 18)"], [String(21 - review!.findings.length)]]);
  expect(review!.findings.map(({ severity }) => severity).slice(0, 4)).toEqual(["P0", "P1", "P2", "P3"]);
  expect(review!.findings.length).toBeGreaterThanOrEqual(12);
});

const REVIEWED = { outcome: "completed", stage: "output", reason: "changes_requested", reviewer: { tool: "codex", version: CODEX_VERSION, model: REVIEW_MODEL } } as const;
const found = (more: Partial<Finding> = {}): Finding => ({ path: "src/x.ts", side: "new", from_line: 10, to_line: 10, severity: "P1", title: "제목", detail: "설명", fix: "고침", ...more });
function written(findings: readonly Finding[]) {
  const result = pullResultOf({ ...REVIEWED, reviewed: { change: changeDigest(REQUEST), verdict: "changes_requested", findings, left_out: { binary: 0, rules: 0 } } });
  expect(parseResult(result, "result")).toEqual(result);
  expect(releaseResult(encode(canonicalJson(result)))).toEqual({ status: "ok", result });
  return { result, review: readPullResult(result, REQUEST)! };
}

test("결과의 상한: 긴 설명은 뒤를 자르고 그렇게 적고, 바이트의 상한을 넘으면 덜 심각한 것을 더 뺀다", () => {
  const detail = '가"\n😀'.repeat(250);
  const { review } = written([found({ detail })]);
  const [only] = review.findings;
  expect([only!.cut, detail.startsWith(only!.detail!), only!.detail!.length > 200]).toEqual([true, true, true]);
  const wide = written(Array.from({ length: 13 }, (_, at) => found({ severity: at === 12 ? "P0" : "P2", detail: "😀".repeat(1_000) })));
  expect([wide.review.findings[0]!.severity, wide.review.findings.length + wide.review.findings_left_out, wide.review.findings.length <= 10]).toEqual(["P0", 13, true]);
});

test("지적의 글: 비밀로 보이면 그 글만, 이어야 비밀이 되면 모두 비우고, 자리는 남긴다. 잘려 나갈 단서도 자르기 전에 본다", () => {
  const texts = (...findings: Partial<Finding>[]) => written(findings.map(found)).review.findings.map(({ title, detail, from_line }) => [title, detail, from_line]);
  const plain = ["제목", "설명", 10];
  const hidden = [null, null, 10];
  expect(texts({ title: `토큰 ${GITHUB_TOKEN}` }, {})).toEqual([hidden, plain]);
  expect(texts({ detail: `토큰 ${GITHUB_TOKEN}` }, {})).toEqual([hidden, plain]);
  // 어디에서 잘리든 앞부분만 남은 토큰이 나가지 않는다.
  for (let pad = 300; pad < 380; pad++) expect(texts({ detail: `${"나 ".repeat(pad / 2)}${GITHUB_TOKEN}` }, {})).toEqual([hidden, plain]);
  expect(texts({ detail: "설정 password" }, { title: "=Winter-harbor-42" })).toEqual([hidden, hidden]);
});

test("지적의 경로: 비밀로 보이거나 항목에 들지 않는 경로의 지적은 빼고 센다", () => {
  const { result, review } = written([found({ path: `names/${EMAIL}` }), found({ path: `${"긴".repeat(150)}/${"길".repeat(300)}` }), found()]);
  expect([review.findings.map(({ path }) => path), review.findings_left_out, itemsOf(result, "findings")]).toEqual([["src/x.ts"], 2, ["3 (P0 0, P1 3, P2 0, P3 0)"]]);
});

test("결과 읽기: 다른 PR이나 다른 커밋의 결과, 앞뒤가 어긋난 결과는 읽지 않는다", async () => {
  const { result } = await go({ steps: { review: answers("changes_requested", [finding({ from_line: 10, to_line: 10 })]) } });
  expect(readPullResult(result, REQUEST)).not.toBeNull();
  for (const [name, value] of Object.entries({ repository: "example-org/other", repository_id: 78, number: 13, base_commit: "1".repeat(40), base_tree: "1".repeat(40), head_commit: "1".repeat(40), head_tree: "1".repeat(40) })) {
    expect([name, readPullResult(result, { ...REQUEST, [name]: value })]).toEqual([name, null]);
  }
  const changed = (edit: (text: string) => string | null) => ({ ...result, items: result.items.flatMap(({ kind, text }) => edit(text) === null ? [] : [{ kind, text: edit(text)! }]) });
  for (const broken of [
    { ...result, outcome: "failed" as const },
    changed((text) => (text.startsWith("finding 1") ? null : text)),
    changed((text) => text.replace("P1 1", "P1 2")),
    changed((text) => text.replace("P0 0, P1 1", "P0 1, P1 0")),
    changed((text) => text.replace('"cut":false', '"cut":false,"note":"x"')),
    changed((text) => (text.startsWith("verdict") ? null : text)),
    { ...result, items: [...result.items, { kind: "finding" as const, text: "verdict: pass" }] },
  ]) expect(readPullResult(broken, REQUEST)).toBeNull();
  // 빠진 것이나 심각한 지적이 있는 통과, 지적 없는 수정 요구.
  const judged = (verdict: "pass" | "changes_requested", findings: readonly Finding[], left_out = { binary: 0, rules: 0 }) =>
    readPullResult(pullResultOf({ ...REVIEWED, reason: verdict === "pass" ? null : verdict, reviewed: { change: changeDigest(REQUEST), verdict, findings, left_out } }), REQUEST);
  expect([judged("pass", []), judged("pass", [found({ severity: "P2" })])].map((review) => review?.verdict)).toEqual(["pass", "pass"]);
  expect([judged("pass", [], { binary: 1, rules: 0 }), judged("pass", [], { binary: 0, rules: 1 }), judged("pass", [found()]), judged("pass", [found({ severity: "P0" })]), judged("changes_requested", [])]).toEqual([null, null, null, null, null]);
});

test("리뷰어의 실패와 취소: 까닭을 가르고 판정을 내지 않는다", async () => {
  for (const [review, end] of [
    [ends({ kind: "limited", cause: "usage_limit" }), ["failed", "reviewer", "usage_limit"]],
    [ends({ kind: "finished", answer: encode(answerOf("0".repeat(64), "pass")) }), ["failed", "review", "other_bundle"]],
    [answers("pass", [finding({ from_line: 10, to_line: 10 })]), ["failed", "review", "pass_with_serious"]],
  ] as const) expect((await go({ steps: { review } })).end).toEqual([...end]);
  const abort = new AbortController();
  const late = await go({ options: { signal: abort.signal }, steps: { review: (options) => (abort.abort(), answers("pass")(options)) } });
  expect([late.end, late.review]).toEqual([["failed", "output", "cancelled"], null]);
  const stuck = await go({ isStuck: true, steps: { remove: () => Promise.reject(new Error("x")) } });
  expect([stuck.end, stuck.review]).toEqual([["failed", "output", "state_not_cleared"], null]);
}, 20_000);

test("끝에서 끝까지: 실제 리뷰 실행을 지나고, 도는 동안의 신호는 리뷰어를 끝내고 판정을 내지 않는다", async () => {
  for (const hangs of [false, true]) {
    const dir = fresh();
    const [bin, ran] = [join(dir, "codex"), join(dir, "ran.json")];
    writeFileSync(bin, `#!${process.execPath}
const { writeFileSync } = require("node:fs");
if (process.argv[2] === "--version") { console.log("codex-cli ${CODEX_VERSION}"); process.exit(0); }
const stdin = await Bun.stdin.text();
writeFileSync(${JSON.stringify(ran)}, String(process.pid));
if (${hangs}) await Bun.sleep(60_000);
const answer = ${JSON.stringify(answerOf("", "changes_requested", [finding({ from_line: 10, to_line: 10 })]))};
answer.bundle_digest = /^bundle_digest: (.*)$/m.exec(stdin)[1];
for (const event of [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, { type: "item.completed", item: { id: "i", type: "agent_message", text: JSON.stringify(answer) } }, { type: "turn.completed", usage: {} }]) console.log(JSON.stringify(event));
`);
    chmodSync(bin, 0o755);
    const abort = new AbortController();
    const running = go({ options: { codexBin: bin, signal: abort.signal }, steps: { review: (review) => runReview({ ...review, root }) } });
    for (let wait = 0; hangs && !existsSync(ran) && wait < 1_000; wait++) await Bun.sleep(10);
    if (hangs) abort.abort();
    const { end, review } = await running;
    expect<unknown[]>([end, review?.findings.length]).toEqual(hangs ? [["failed", "reviewer", "cancelled"], undefined] : [["completed", "output", "changes_requested"], 1]);
    expect(existsSync(`/proc/${readFileSync(ran, "utf8")}`)).toBe(false);
  }
}, 30_000);
