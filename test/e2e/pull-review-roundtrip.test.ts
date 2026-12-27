// 공개 PR 리뷰 부탁의 종단 시험: 가짜 모델의 start_worker {role, repository, number} → 실제 본체 init, 연결기, 세션 실행기(상호 TLS) → 실제 감독이 현관에 두 커밋을 물어
// 부탁을 적고 배정 → worker_result. 가짜는 review-roundtrip.test.ts와 같고 현관의 PR 답을 더한다. 계약 v1의 시작 지시가 이 역할에 묶음을 요구해 실행기에는 닿지 않는다
// (src/supervisor/runtime/pull-assign.md "시작"). 그래서 감독이 보관한 그 부탁의 바이트를 실제 역할의 차례(runRole)에 넣어 보고, 그 결과를 감독의 읽기로 다시 읽는다.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readArchive } from "../../src/author/archive.ts";
import { gitBlobSha, gitTreeSha } from "../../src/author/git-object.ts";
import { attemptOf } from "../../src/reviewer/codex.ts";
import { changeDigest, readPullRequest } from "../../src/reviewer/pull-request.ts";
import { runRole, type Steps, STEPS } from "../../src/reviewer/run.ts";
import { briefReader } from "../../src/supervisor/runtime/tools-adapter.ts";
import { pullReviewOutcome } from "../../src/supervisor/scheduler/pull-review-result.ts";
import { createFileResultBackend } from "../../src/supervisor/scheduler/result-store-file.ts";
import { file as tarFile, folder, gz, pax, TOP } from "../author/tar.ts";
import { scratch } from "../executor/support.ts";
import { fakeToken } from "../reviewer/codex-support.ts";
import { answerOf, finding } from "../reviewer/role-support.ts";
import { encode, file } from "../reviewer/support.ts";
import { bodyInit, cleanUp, firstBoot, modelResults, proxy, running, sessionExecutor, supervisor, textOf, until, world } from "./session-world.ts";
import { identity, PROFILE, REVIEWING, workerExecutor } from "./worker-world.ts";

afterEach(cleanUp);

const DIAGNOSIS = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: PROFILE };
const PULLS = { assignDeadlineMs: 22 * 60_000, runTokens: 100_000 };
const [REPOSITORY, NUMBER] = ["example-org/example-app", 12];
const ASK = ["start_worker", { role: "pr_review", repository: REPOSITORY, number: NUMBER }];
const RESULT = ["worker_result", { ref: "$ref" }, ["result_not_ready", "result_cleanup_pending"]];
const SAY = ["request_reply", { text: "답: $said" }];

const RULES = file("AGENTS.md", "규칙\n");
const SIDES = {
  base: { commit: "b".repeat(40), files: [RULES, file("src/x.ts", "하나\n둘\n셋\n")] },
  head: { commit: "e".repeat(40), files: [RULES, file("src/x.ts", "하나\n둘 고침\n셋\n")] },
} as const;
const treeOf = ({ files }: (typeof SIDES)["base" | "head"]) => gitTreeSha(files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
const archiveOf = ({ commit, files }: (typeof SIDES)["base" | "head"]) => gz([pax("g", ["comment", commit]), { name: `${TOP}/`, type: "5" }, tarFile(files[0].path, files[0].content), folder("src"), tarFile(files[1].path, files[1].content)]);
const PINNED = { state: "pinned", repository_id: 77, draft: false, base: { commit: SIDES.base.commit, tree: treeOf(SIDES.base) }, head: { commit: SIDES.head.commit, tree: treeOf(SIDES.head) } };

async function scene({ on = true, body = true, admitted = true } = {}) {
  const w = world(undefined, body ? { pulls: true } : {});
  w.pulls[`${REPOSITORY}#${NUMBER}`] = PINNED;
  const storeId = await firstBoot(w);
  const relay = proxy();
  const port = await relay.listening;
  const [diagnosis, reviewer] = [await identity(), await identity()];
  const row = (who: typeof reviewer) => ({ storeId: who.store.storageId, publicKeyRaw: who.key.raw });
  const sup = await supervisor(w, storeId, { settings: DIAGNOSIS, worker: row(diagnosis), ...(on ? { pulls: { settings: PULLS, worker: row(reviewer), admitted } } : {}) });
  relay.target.port = sup.port;
  const reviewing = on ? workerExecutor(w, port, reviewer, REVIEWING) : null;
  bodyInit(w);
  sessionExecutor(w, port);
  await running(sup);
  const say = async (calls: unknown[][]) => {
    const { jobId } = await sup.front.submit([...calls, SAY]);
    const outputs = () => sup.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
    await until(() => outputs().length > 0, "답", 45_000);
    return { jobId, said: await sup.front.textIn(outputs()[0]!) };
  };
  const runs = () => {
    const read = sup.ledger.listRuns();
    if (!read.known) throw new Error("실행");
    return read.value.filter(({ role }) => role !== null);
  };
  const lookups = () => sup.front.received.all().filter((e) => e.header.action === "pull_lookup").map((e) => e.body);
  return { w, sup, reviewing, say, runs, lookups, answers: (name: string) => modelResults(w).filter((r) => r.name === name) };
}

test("PR의 저장소와 번호로 부탁하면 감독이 현관에 한 번 물어 두 커밋을 적고 배정하며, 시작할 수 없는 실행은 닫혀 결과가 없다고 돌아온다. 보관한 부탁은 역할이 그대로 읽어 리뷰한다", async () => {
  const s = await scene();
  const { jobId, said } = await s.say([ASK, RESULT]);
  expect(textOf(s.answers("start_worker")[0])).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
  expect(said).toBe("답: result_check_failed");
  expect(s.lookups()).toEqual([{ repository: REPOSITORY, number: NUMBER }]);
  expect(s.sup.log.all().filter((e) => e.event === "pull_review_tools").map((e) => e.fields)).toEqual([{ linked: true, reviewExecutors: 1 }]);
  expect(s.sup.log.all().filter((e) => e.event === "assign_held").map((e) => e.fields)).toContainEqual({ runId: expect.any(String), reason: "pull_unstartable", closed: true });
  const { ref } = textOf(s.answers("start_worker")[0]) as { ref: string };
  const row = s.sup.ledger.readToolRequest({ owner: jobId, ref });
  if (!row.known || row.value === null) throw new Error("부탁");
  const stored = createFileResultBackend({ dir: s.w.results, maxRecordBytes: 20_480 });
  if (stored.status !== "ok") throw new Error("보관소");
  const brief = briefReader(s.sup.ledger, stored.backend)({ ref: row.value.sourceRef as string, owner: jobId, digest: row.value.inputDigest, now: Date.now() });
  if (brief.status !== "ok") throw new Error(brief.status);
  const request = readPullRequest(brief.bytes);
  if (!request.ok) throw new Error(request.reason);
  expect(request).toMatchObject({ repository: REPOSITORY, repository_id: 77, number: NUMBER, base_commit: SIDES.base.commit, head_commit: SIDES.head.commit });

  expect(s.runs().map(({ role, state, snapshotDigest }) => [role, state, snapshotDigest])).toEqual([["pr_review", "not_started", changeDigest(request)]]);
  expect(s.reviewing!.launcher.spawned).toBe(0);

  // 받기와 모델만 가짜다. 자료에 적힌 변경의 이름을 옮겨 적는 리뷰어다.
  const steps: Steps = {
    ...STEPS,
    isMemory: () => true,
    leftover: async () => 0,
    download: async ({ commit }) => ({ ok: true, bytes: archiveOf(commit === SIDES.base.commit ? SIDES.base : SIDES.head) }),
    unpack: (bytes, commit) => readArchive(bytes, commit),
    review: async ({ material }) => {
      const digest = /^bundle_digest: (.*)$/m.exec(Buffer.from(material).toString("utf8"))![1]!;
      const end = { kind: "finished", answer: encode(answerOf(digest, "changes_requested", [finding()])) } as const;
      return { end, attempt: attemptOf(end), reviewer: { tool: "codex", version: "0.0.0", model: "model" } };
    },
  } as Steps;
  const result = await runRole({ input: brief.bytes, bundleFile: "/absent/bundle", codexBin: "/absent/bin", stateDir: join(scratch(), "state"), auth: { method: "subscription", token: fakeToken() }, relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal }, steps);
  expect(pullReviewOutcome(result, request)).toEqual({ state: "reviewed", verdict: "changes_requested", severities: { P0: 0, P1: 1, P2: 0, P3: 0 }, omitted: { binary: 0, rules: 0 } });
}, 120_000);

test("현관의 거절은 이름 그대로 돌아오고 아무것도 적지 않는다. 역할 표가 방식을 비워 둔 지금은 켜도 묻기 전에 거절한다", async () => {
  const s = await scene();
  s.w.pulls[`${REPOSITORY}#${NUMBER}`] = { state: "unavailable", reason: "pull_from_fork" };
  expect((await s.say([ASK])).said).toBe("답: pull_from_fork");
  expect([s.runs(), s.sup.ledger.listWaitingToolRequests()]).toEqual([[], { known: true, value: [] }]);
  expect(s.sup.log.all().filter((e) => e.event === "pull_pin").map((e) => e.fields)).toEqual([{ kind: "unavailable", why: "pull_from_fork" }]);
  await cleanUp();
  const shut = await scene({ admitted: false });
  expect((await shut.say([ASK])).said).toBe("답: account_not_allowed");
  expect([shut.lookups(), shut.runs()]).toEqual([[], []]);
}, 180_000);

test("한쪽만 켜면 맡기지 않는다: 끈 본체의 연결기는 감독에 보내지 않고, 끈 감독은 모르는 칸으로 거절한다. 둘 다 현관에 묻지 않는다", async () => {
  const off = await scene({ body: false });
  await off.say([ASK]);
  expect(off.answers("start_worker").map((note) => note.answer?.error?.message)).toEqual(["unknown tool"]);
  expect([off.lookups(), off.runs()]).toEqual([[], []]);
  await cleanUp();
  const alone = await scene({ on: false });
  expect((await alone.say([ASK])).said).toBe("답: unknown_field");
  expect([alone.lookups(), alone.runs()]).toEqual([[], []]);
  expect(alone.sup.log.all().filter((e) => e.event.startsWith("pull_"))).toEqual([]);
}, 180_000);
