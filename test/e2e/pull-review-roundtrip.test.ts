// 공개 PR 리뷰의 종단 시험: 가짜 모델의 start_worker {role, repository, number} → 실제 본체 init, 연결기, 세션 실행기(상호 TLS) → 실제 감독이 현관에 두 커밋을 물어 부탁을 적고
// 배정 → 실제 작업자 실행기(상호 TLS) → 실제 역할의 차례 → 결과 → worker_result. 가짜는 review-roundtrip.test.ts와 같고, 역할에서는 GitHub와 모델만 가짜다(fake-pull-review.ts).
import { afterEach, expect, test } from "bun:test";
import { changeDigest, readPullRequest } from "../../src/reviewer/pull-request.ts";
import { SIDES, treeOf } from "./pull-sides.ts";
import { botReads } from "../supervisor/frontdoor/bot-review-content.ts";
import { bodyInit, cleanUp, firstBoot, modelResults, proxy, running, sessionExecutor, supervisor, textOf, until, world } from "./session-world.ts";
import { identity, PROFILE, REVIEWING, REVIEWING_BUNDLES, workerExecutor } from "./worker-world.ts";

afterEach(cleanUp);

const DIAGNOSIS = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: PROFILE };
const PULLS = { assignDeadlineMs: 22 * 60_000, runTokens: 100_000 };
const [REPOSITORY, NUMBER] = ["example-org/example-app", 12];
const ASK = ["start_worker", { role: "pr_review", repository: REPOSITORY, number: NUMBER }];
const RESULT = ["worker_result", { ref: "$ref" }, ["result_not_ready", "result_cleanup_pending"]];
const PUBLISH = ["request_publication", { ref: "$first" }];
const SAY = ["request_reply", { text: "답: $said" }];

const PINNED = { state: "pinned", repository_id: 77, draft: false, base: { commit: SIDES.base.commit, tree: treeOf(SIDES.base) }, head: { commit: SIDES.head.commit, tree: treeOf(SIDES.head) } };

// on이 거짓이면 리뷰 실행기는 등록돼 붙어 있고 환경만 없는 감독이다.
async function scene({ on = true, body = true, reviewer: as = REVIEWING as typeof REVIEWING | typeof REVIEWING_BUNDLES } = {}) {
  const w = world(undefined, body ? { pulls: true } : {});
  w.pulls[`${REPOSITORY}#${NUMBER}`] = PINNED;
  const storeId = await firstBoot(w);
  const relay = proxy();
  const port = await relay.listening;
  const [diagnosis, reviewer] = [await identity(), await identity()];
  const row = (who: typeof reviewer) => ({ storeId: who.store.storageId, publicKeyRaw: who.key.raw });
  const sup = await supervisor(w, storeId, { settings: DIAGNOSIS, worker: row(diagnosis), pulls: { ...(on ? { settings: PULLS } : {}), worker: row(reviewer) } });
  relay.target.port = sup.port;
  const reviewing = workerExecutor(w, port, reviewer, as);
  bodyInit(w);
  sessionExecutor(w, port);
  await running(sup);
  const say = async (calls: unknown[][], words = `https://github.com/${REPOSITORY}/pull/${NUMBER} 리뷰해 줘`) => {
    const { jobId } = await sup.front.submit([...calls, SAY], words);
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
  const published = () => sup.front.received.all().filter((e) => e.header.action === "publication_candidate");
  return { w, sup, reviewing, say, runs, lookups, published, answers: (name: string) => modelResults(w).filter((r) => r.name === name) };
}

test("PR의 저장소와 번호로 부탁하면 감독이 현관에 한 번 물어 두 커밋을 적고, 실행기가 묶음 없이 띄운 역할이 그 두 커밋을 리뷰해 판정과 수가 본체로 돌아온다", async () => {
  const s = await scene();
  const { said } = await s.say([ASK, RESULT]);
  expect(textOf(s.answers("start_worker")[0])).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
  expect(s.lookups()).toEqual([{ repository: REPOSITORY, number: NUMBER }]);
  expect(s.sup.log.all().filter((e) => e.event === "pull_review_tools").map((e) => e.fields)).toEqual([{ linked: true, reviewExecutors: 1 }]);

  // 역할이 표준 입력으로 받은 바이트가 현관이 답한 두 커밋의 부탁이고, 실행의 snapshotDigest가 그 변경의 이름이다.
  const request = readPullRequest(new TextEncoder().encode(s.reviewing.received()));
  if (!request.ok) throw new Error(request.reason);
  expect(request).toMatchObject({ repository: REPOSITORY, repository_id: 77, number: NUMBER, base_commit: SIDES.base.commit, head_commit: SIDES.head.commit });
  expect(s.reviewing.launcher.spawned).toBe(1);
  expect(() => s.reviewing.file("input.bin")).toThrow("ENOENT");
  await until(() => s.runs()[0]?.cleanedReceiptId !== null, "정리");
  expect(s.runs().map(({ role, snapshotDigest }) => [role, snapshotDigest])).toEqual([["pr_review", changeDigest(request)]]);

  const answer = textOf(s.answers("worker_result").at(-1));
  expect(answer).toMatchObject({ outcome: "ok", pull_review: { state: "reviewed", verdict: "changes_requested", severities: { P0: 0, P1: 1, P2: 0, P3: 0 }, omitted: { binary: 0, rules: 0 } } });
  expect(said).not.toContain("result_check_failed");
}, 120_000);

test("끝난 리뷰는 그 PR을 말한 입력의 후보 하나로 나가고, 같은 부름을 다시 해도 하나다. 현관이 물으면 봇이 받는 꼴의 내용을 주고, 다음 말에서는 그 리뷰를 내지 못한다", async () => {
  const s = await scene();
  expect(s.sup.log.all().filter((e) => e.event === "publication_tool").map((e) => e.fields)).toEqual([{ linked: true, changes: false, pullReviews: true }]);
  const { jobId } = await s.say([ASK, RESULT, PUBLISH, PUBLISH]);
  expect(s.answers("request_publication").map(textOf)).toEqual(Array(2).fill({ outcome: "ok", tool: "request_publication", job_id: expect.any(String), delivery: "pending" }));
  const [candidate, ...more] = s.published();
  expect([candidate!.body, more]).toEqual([expect.objectContaining({ kind: "pull_request_review", run_id: s.runs()[0]!.runId, input_job_id: jobId }), []]);

  expect(s.sup.log.all().filter((e) => e.event === "role_usage").map((e) => e.fields)).toEqual([{ runId: s.runs()[0]!.runId, role: "pr_review", used: 22561, responses: 1, output: 931 }]);
  const bytes = await s.sup.front.bytesIn(candidate!);
  expect(Buffer.from(bytes).toString("utf8")).not.toContain("역할 사용량:");
  expect(JSON.stringify([candidate, modelResults(s.w)])).not.toContain("역할 사용량:");
  const review = botReads(bytes);
  expect(review).toEqual({
    v: 1, repository: REPOSITORY, repository_id: 77, number: NUMBER, head_commit: SIDES.head.commit, verdict: "changes_requested",
    counts: { P0: 0, P1: 1, P2: 0, P3: 0 }, left_out: 0, omitted: { binary: 0, rules: 0 }, findings: [expect.objectContaining({ severity: "P1", path: "src/x.ts", title: expect.any(String), detail: expect.any(String) })],
  });
  // 지적의 글은 현관에만 간다.
  const { title, detail } = (review!.findings as { title: string; detail: string }[])[0]!;
  for (const text of [title, detail]) expect([modelResults(s.w), s.sup.log.all()].map((said) => JSON.stringify(said).includes(text))).toEqual([false, false]);

  const { ref } = textOf(s.answers("start_worker")[0]) as { ref: string };
  await s.say([["request_publication", { ref }]]);
  expect(textOf(s.answers("request_publication").at(-1))).toMatchObject({ outcome: "refused", reason: "not_found" });
  expect(s.published()).toHaveLength(1);
}, 120_000);

test("PR 리뷰를 받는다고 적지 않은 리뷰 실행기는 그 시작을 까닭과 함께 바로 닫는다: 역할은 뜨지 않고 자리가 비며 본체는 실패로 안다", async () => {
  const s = await scene({ reviewer: REVIEWING_BUNDLES });
  await s.say([ASK, RESULT]);
  const [run] = s.runs();
  expect(s.reviewing.lines).toContain(`PR 리뷰를 띄우지 않는다 run=${run!.runId} reason=pull_request_not_in_profile`);
  expect(s.reviewing.launcher.spawned).toBe(0);
  await until(() => s.runs()[0]?.stopReceiptId !== null, "닫힘");
  expect(textOf(s.answers("worker_result").at(-1))).toMatchObject({ outcome: "refused", reason: "result_check_failed" });
}, 120_000);

test("현관의 거절은 이름 그대로 돌아오고 아무것도 적지 않는다", async () => {
  const s = await scene();
  s.w.pulls[`${REPOSITORY}#${NUMBER}`] = { state: "unavailable", reason: "pull_from_fork" };
  expect((await s.say([ASK])).said).toBe("답: pull_from_fork");
  expect([s.runs(), s.sup.ledger.listWaitingToolRequests()]).toEqual([[], { known: true, value: [] }]);
  expect(s.sup.log.all().filter((e) => e.event === "pull_pin").map((e) => e.fields)).toEqual([{ kind: "unavailable", why: "pull_from_fork" }]);
}, 120_000);

test("관리자가 말한 PR과 다른 인자는 현관에 PR을 묻기 전에 거절하고, 다음 말에서 맞게 부탁하면 맡긴다", async () => {
  const s = await scene();
  expect((await s.say([ASK], `${REPOSITORY}#${NUMBER + 1} 리뷰해 줘`)).said).toBe("답: pull_not_named");
  expect([s.lookups(), s.runs(), s.sup.ledger.listWaitingToolRequests()]).toEqual([[], [], { known: true, value: [] }]);
  expect(s.sup.log.all().filter((e) => e.event === "pull_pin").map((e) => e.fields)).toEqual([{ kind: "not_named" }]);
  await s.say([ASK]);
  expect(s.lookups()).toEqual([{ repository: REPOSITORY, number: NUMBER }]);
}, 120_000);

test("한쪽만 켜면 맡기지 않는다: 끈 본체의 연결기는 감독에 보내지 않고, 끈 감독은 리뷰 실행기가 붙어 있어도 모르는 칸으로 거절한다. 둘 다 현관에 묻지 않는다", async () => {
  const off = await scene({ body: false });
  await off.say([ASK, ["request_publication", { ref: crypto.randomUUID() }]]);
  for (const name of ["start_worker", "request_publication"]) expect([name, off.answers(name).map((note) => note.answer?.error?.message)]).toEqual([name, ["unknown tool"]]);
  expect([off.lookups(), off.runs()]).toEqual([[], []]);
  await cleanUp();
  const alone = await scene({ on: false });
  expect((await alone.say([ASK])).said).toBe("답: unknown_field");
  expect(alone.answers("start_worker").map((note) => note.answer!.result!.content[0]!.text)).toEqual(['{"outcome":"refused","tool":"start_worker","reason":"unknown_field","field":"repository"}']);
  expect([alone.lookups(), alone.runs(), alone.sup.ledger.listWaitingToolRequests(), alone.reviewing.launcher.spawned]).toEqual([[], [], { known: true, value: [] }, 0]);
  expect(alone.sup.log.all().filter((e) => e.event.startsWith("pull_") || e.event === "publication_tool")).toEqual([]);
  await alone.say([["request_publication", { ref: crypto.randomUUID() }]]);
  expect(textOf(alone.answers("request_publication").at(-1))).toMatchObject({ outcome: "refused", reason: "unknown_tool" });
}, 180_000);
