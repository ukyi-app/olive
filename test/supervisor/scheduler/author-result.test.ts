// 작성 결과를 상태로 읽는 것(src/supervisor/scheduler/author-result.ts). 결과는 작성 역할의 코드(resultOf)와 묶음 짓기(buildBundle)로 만들어 비밀
// 검사(releaseResult)까지 지난 것이고, 영수증은 제품의 명령 표에 맞춘 값이다. 보관소는 대역이다.
import { expect, test } from "bun:test";
import { buildBundle, readBundle } from "../../../src/author/bundle.ts";
import { COMMANDS } from "../../../src/author/commands.ts";
import { gitBlobSha, gitTreeSha } from "../../../src/author/git-object.ts";
import { HOMELAB_SMOKE, readRequest, requestText } from "../../../src/author/request.ts";
import { type Ending, resultOf } from "../../../src/author/result.ts";
import { withRoleUsage } from "../../../src/claude/role-usage.ts";
import { canonicalJson, type Result } from "../../../src/contract/v1/index.ts";
import { authorChange } from "../../../src/supervisor/scheduler/author-result.ts";
import { releaseResult } from "../../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../../src/supervisor/scheduler/result-store.ts";
import { artifactRef, sha256Hex } from "../../../src/transport/artifact.ts";
import * as cards from "../../author/card-cases.ts";
import { id } from "../../ledger/helpers.ts";
import * as plants from "../../secret-scan/plants.ts";

const RUN = id();
const COMMIT = "c".repeat(40);
const BASE = [{ path: "README.md", mode: "100644" as const, blob: gitBlobSha(Buffer.from("hello\n")) }];
const TREE = gitTreeSha(BASE);
const bundleOf = (text: string, words = { title: "fix: 고친다", body: "끝" }) => {
  const built = buildBundle({ repository: HOMELAB_SMOKE, base_commit: COMMIT, base: BASE, changes: [{ path: "README.md", file: { mode: "100644", content: Buffer.from(text) } }], ...words }, []);
  if (!built.ok) throw new Error(built.reason);
  return built.bytes;
};
const BUNDLE = bundleOf("hello 2\n");
const read = readBundle(BUNDLE, [], HOMELAB_SMOKE);
if (!read.ok) throw new Error(read.reason);
const RECEIPT = {
  format: "olive-verification-receipt/v1", bundle_digest: sha256Hex(BUNDLE), repository: HOMELAB_SMOKE, base_commit: COMMIT, result_tree: read.head.result_tree, command_id: "smoke-test", commands_revision: COMMANDS.revision,
  tool_digest: COMMANDS.find(HOMELAB_SMOKE, "smoke-test")!.toolchain.sha256, outcome: "passed", exit_code: 0, log_digest: "b".repeat(64), log_bytes: 7, verified_at: 1_800_000_000_000,
};
const REQUEST = { repository: "ukyi-app/homelab-smoke", base_commit: COMMIT, base_tree: TREE, request: "인사말을 고친다" };
const requestOf = (change: Partial<typeof REQUEST> = {}) => readRequest(new TextEncoder().encode(requestText({ ...REQUEST, ...change })!));

const passed = (receipt: object | null = RECEIPT): Ending => ({ outcome: "completed", stage: "output", reason: null, ...(receipt === null ? {} : { receipt: Buffer.from(canonicalJson(receipt)) }) });
interface Case {
  ending?: Ending;
  // 실행기가 결과에 붙인 참조의 묶음. null이면 참조가 없다.
  claimed?: Uint8Array | null;
  // 보관소의 답.
  stored?: { status: "ok"; bytes: Uint8Array } | { status: "missing" | "unknown" };
  request?: ReturnType<typeof requestOf>;
  edit?: (result: Result) => Result;
  // 고친 내용의 글을 싣는 감독인가. 없으면 인자를 넘기지 않는다.
  notes?: boolean;
}
function change({ ending = passed(), claimed = BUNDLE, stored = { status: "ok", bytes: BUNDLE }, request = requestOf(), edit = (result) => result, notes }: Case = {}) {
  const result = edit({ ...resultOf(ending, []), refs: claimed === null ? [] : [artifactRef({ digest: sha256Hex(claimed), length: claimed.length })] });
  const released = releaseResult(resultBody(result));
  if (released.status !== "ok") throw new Error(released.status);
  const asked: unknown[] = [];
  const answer = authorChange(released.result, RUN, request, { read: (...args) => (asked.push(args), stored.status === "ok" ? { ...stored, expiresAt: Number.MAX_SAFE_INTEGER } : stored) }, false, ...(notes === undefined ? [] : [notes]));
  return { answer, asked };
}

test("통과: 결과의 참조로 읽은 묶음이 영수증, 부탁의 기준과 맞을 때만 changed이고, 묶음의 digest와 파일 수만 준다", () => {
  const { answer, asked } = change();
  expect(answer).toEqual({ state: "changed", bundle_digest: sha256Hex(BUNDLE), changed_files: 1, verification: "passed" });
  expect(asked).toEqual([[RUN, sha256Hex(BUNDLE)]]);
});

test("고친 내용의 글: 켠 감독의 changed에만 칸 하나가 더해지고, 끈 감독의 답은 바이트까지 그대로다. 다른 상태에는 붙지 않는다", () => {
  const plain = `{"state":"changed","bundle_digest":"${sha256Hex(BUNDLE)}","changed_files":1,"verification":"passed"}`;
  expect([change(), change({ notes: false })].map(({ answer }) => JSON.stringify(answer))).toEqual([plain, plain]);
  const notes = { verified: false, title: "fix: 고친다", description: "끝", description_cut: false, files: [{ name: "`README.md`", change: "modified" }], more_files: 0, hidden_files: 0, left_out: [] };
  expect(change({ notes: true }).answer).toEqual({ ...JSON.parse(plain), author_notes: notes });
  const others: Case[] = [{ claimed: null }, { stored: { status: "missing" } }, { stored: { status: "unknown" } }, { ending: passed(null) }, { request: null }, { ending: { outcome: "completed", stage: "collect", reason: "no_changes" }, claimed: null }, { ending: { outcome: "needs_input", stage: "author", reason: "needs_input", words: ["어느 쪽?"] }, claimed: null }];
  for (const other of others) expect(change({ ...other, notes: true })).toEqual(change(other));
});

test("고친 내용의 글이 비밀 검사에 걸려도 상태는 changed 그대로이고 그 칸만 빠진다", () => {
  const bytes = bundleOf("hello 2\n", { title: `fix: ${plants.GITHUB_TOKEN}`, body: `값은 ${plants.EMAIL} 이다` });
  const other = readBundle(bytes, [], HOMELAB_SMOKE);
  if (!other.ok) throw new Error(other.reason);
  const receipt = { ...RECEIPT, bundle_digest: sha256Hex(bytes), result_tree: other.head.result_tree };
  const { answer } = change({ ending: passed(receipt), claimed: bytes, stored: { status: "ok", bytes }, notes: true });
  expect(answer).toMatchObject({ state: "changed", bundle_digest: sha256Hex(bytes), changed_files: 1, verification: "passed", author_notes: { title: null, description: null, left_out: ["title", "description"], files: [{ name: "`README.md`" }] } });
});

test("사용량을 거르기 전의 결과로도 작성의 판정과 되묻기와 실패의 글이 같다", () => {
  const edit = (result: Result) => withRoleUsage(result, { used: 1129, responses: 3, output: 222 });
  for (const ending of [passed(), { outcome: "needs_input", stage: "author", reason: "needs_input", words: ["어느 쪽?", "첫째", "둘째"] }, { outcome: "failed", stage: "author", reason: "cannot_complete", words: ["멈췄다"] }] as const) {
    const claimed = ending.outcome === "completed" ? BUNDLE : null;
    expect(change({ ending, claimed, edit })).toEqual(change({ ending, claimed }));
  }
});

test("확인 카드로 물을 파일: 스위치와 부탁의 표시가 모두 켜졌을 때만 changed이고, 늘 막는 이름은 그때도 거절한다", () => {
  const end = (edit: cards.Edit, isOn: boolean, card_paths?: "on") => {
    const { bytes, result_tree, paths } = cards.handBundle(edit);
    const receipt = { ...RECEIPT, bundle_digest: sha256Hex(bytes), result_tree };
    const result = releaseResult(resultBody({ ...resultOf(passed(receipt), []), refs: [artifactRef({ digest: sha256Hex(bytes), length: bytes.length })] }));
    if (result.status !== "ok") throw new Error(result.status);
    const request = readRequest(new TextEncoder().encode(requestText({ ...REQUEST, base_tree: cards.TREE, ...(card_paths === undefined ? {} : { card_paths }) })!));
    const answer = authorChange(result.result, RUN, request, { read: () => ({ status: "ok", bytes, expiresAt: Number.MAX_SAFE_INTEGER }) }, isOn);
    return typeof answer === "object" && answer.state === "changed" ? ["changed", answer.changed_files === paths.length] : answer;
  };
  const refused = { state: "unverified", reason: "bundle_rejected" } as never;
  for (const [name, edit] of cards.CARD) {
    for (const [isOn, mark] of [[false, undefined], [false, "on"], [true, undefined]] as const) expect([name, isOn, mark, end(edit, isOn, mark)]).toEqual([name, isOn, mark, refused]);
    expect([name, end(edit, true, "on")]).toEqual([name, ["changed", true]]);
  }
  for (const [name, edit] of cards.ALWAYS) expect([name, end(edit, true, "on")]).toEqual([name, refused]);
});

test("잃은 묶음: 통과한 영수증 줄이 있는데 참조가 없거나 보관된 바이트가 없으면 bundle_lost이고, 보관소를 읽지 못한 것은 모름이다", () => {
  expect(change({ claimed: null })).toEqual({ answer: { state: "bundle_lost" }, asked: [] });
  expect(change({ stored: { status: "missing" } }).answer).toEqual({ state: "bundle_lost" });
  expect(change({ stored: { status: "unknown" } }).answer).toBe("unknown");
});

test("믿을 근거가 하나라도 어긋나면 changed가 아니라 까닭이 있는 unverified다", () => {
  const other = bundleOf("hello 3\n");
  const cases: [string, Case][] = [
    ["receipt_missing", { ending: passed(null) }],
    ["other_bundle", { claimed: other, stored: { status: "ok", bytes: other } }],
    ["bundle_rejected", { stored: { status: "ok", bytes: Buffer.from("묶음이 아니다") } }],
    ["commands_changed", { ending: passed({ ...RECEIPT, commands_revision: "f".repeat(64) }) }],
    ["receipt_not_passed", { ending: passed({ ...RECEIPT, outcome: "failed", exit_code: 1 }) }],
    ["receipt_inconsistent", { ending: passed({ ...RECEIPT, exit_code: 1 }) }],
    ["other_base", { request: requestOf({ base_commit: "d".repeat(40) }) }],
    ["other_base", { request: requestOf({ base_tree: "d".repeat(40) }) }],
    ["request_unreadable", { request: null }],
    ["request_unreadable", { request: requestOf({ repository: "ukyi-app/olive" }) }],
    ["result_cut", { edit: (result) => ({ ...result, summary: "뒤가 빠졌다…[뒤가 잘림]", refs: [] }) }],
  ];
  for (const [reason, over] of cases) expect([reason, change(over).answer]).toEqual([reason, { state: "unverified", reason }]);
});

test("바꿀 것 없음, 되물음, 실패는 묶음을 읽지 않고, 실패는 단계와 까닭과 덧붙인 것을 그대로 옮긴다", () => {
  const ends: [Ending, object][] = [
    [{ outcome: "completed", stage: "collect", reason: "no_changes" }, { state: "no_changes" }],
    [{ outcome: "needs_input", stage: "author", reason: "needs_input", words: ["어느 파일인가?", "README"] }, { state: "needs_input", words: ["어느 파일인가?", "README"] }],
    [{ outcome: "failed", stage: "collect", reason: "protected_path", file: 2, rule: ".github/**" }, { state: "failed", stage: "collect", reason: "protected_path", details: { file: "2", rule: ".github/**" }, words: [] }],
    [{ outcome: "failed", stage: "author", reason: "token_limit", why: "정해 둔 토큰 상한에 닿아 멈췄어요." }, { state: "failed", stage: "author", reason: "token_limit", details: { why: "정해 둔 토큰 상한에 닿아 멈췄어요." }, words: [] }],
    [{ outcome: "failed", stage: "author", reason: "cannot_do", words: ["권한이 없다"] }, { state: "failed", stage: "author", reason: "cannot_do", details: {}, words: ["권한이 없다"] }],
  ];
  for (const [ending, expected] of ends) expect(change({ ending, claimed: null })).toEqual({ answer: expected as never, asked: [] });
  // 역할이 낸 파일 이름은 어디에도 옮기지 않는다.
  const named = change({ ending: { outcome: "failed", stage: "source", reason: "file_too_large", path: "docs/oversize.md" }, claimed: null }).answer;
  expect(named).toEqual({ state: "failed", stage: "source", reason: "file_too_large", details: {}, words: [] });
  // 실행기가 역할의 결과 대신 적은 실패에는 이름표가 없다.
  expect(change({ claimed: null, edit: () => ({ role: "code_author", outcome: "failed", summary: "결과를 읽지 못했다", items: [], refs: [] }) }).answer).toEqual({ state: "failed", stage: null, reason: null, details: {}, words: [] });
});

test("모델이 쓴 글의 비밀은 가린 뒤에만 나가고, 가릴 자리를 짚지 못한 결과는 withheld다", () => {
  const failed: Ending = { outcome: "failed", stage: "author", reason: "cannot_do" };
  const masked = change({ ending: failed, claimed: null, edit: (result) => ({ ...result, items: [...result.items, { kind: "risk", text: `model: 값은 ${plants.GITHUB_TOKEN} 이다` }] }) }).answer;
  expect(masked).toMatchObject({ state: "failed", words: [expect.stringContaining("[masked:")] });
  expect(JSON.stringify(masked)).not.toContain(plants.GITHUB_TOKEN);
  expect(change({ claimed: null, edit: (result) => ({ ...result, summary: "비밀로 보이는 글이 있어 내주지 않음", items: [], refs: [] }) }).answer).toEqual({ state: "withheld" });
});
