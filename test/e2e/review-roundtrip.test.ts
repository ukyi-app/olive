// 자체 리뷰 부탁 한 바퀴의 종단 시험: 작성이 낸 변경을 같은 입력의 start_worker {role, ref}로 맡긴다 → 접수, 배정, 묶음을 붙인 시작 → 실제 리뷰 실행기(상호 TLS)가
// 질문, 묶음, 자격을 받아 띄움 → worker_result의 판정. 가짜는 author-roundtrip.test.ts와 같고 리뷰 프로그램(fake-review.ts)을 더한다. 통과한 변경의 게시(request_publication)도 여기서 본다: 두 영수증을 만드는 길이 같다.
import { afterEach, expect, test } from "bun:test";
import { gitTreeSha } from "../../src/author/git-object.ts";
import { TARGETS } from "../../src/author/request.ts";
import { BASE, ORDERS } from "./fake-author.ts";
import { bodyInit, cleanUp, firstBoot, modelResults, proxy, running, SECRET, sessionExecutor, sha256, supervisor, textOf, until, world } from "./session-world.ts";
import { AUTHORING, identity, PROFILE, REVIEWING, workerExecutor } from "./worker-world.ts";

afterEach(cleanUp);

const DIAGNOSIS = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: PROFILE };
const AUTHOR = { assignDeadlineMs: 45 * 60_000, runTokens: 1_000_000 };
const REVIEW = { assignDeadlineMs: 25 * 60_000, runTokens: 300_000 };
const SMOKE = TARGETS["homelab-smoke"];
const PINNED = { state: "pinned", repository_id: SMOKE.id, commit: "c".repeat(40), tree: gitTreeSha(BASE) };
const ask = (brief: string) => ["start_worker", { role: "code_author", target: "homelab-smoke", task: { purpose: "change", brief } }];
const ASK_REVIEW = ["start_worker", { role: "pr_review", ref: "$ref" }];
const RESULT = ["worker_result", { ref: "$ref" }, ["result_not_ready", "result_cleanup_pending"]];
const SAY = ["request_reply", { text: "답: $said" }];

// reviews: on은 환경과 실행기가 다 있는 감독, registered는 실행기만 등록되고 환경이 없는 감독, none은 둘 다 없는 감독이다.
// notes는 고친 내용의 글을 감독과 본체에 함께 켠다.
async function scene({ reviews = "on", changes, cardPaths, notes }: { readonly reviews?: "on" | "registered" | "none"; readonly changes?: "publish"; readonly cardPaths?: true; readonly notes?: true } = {}) {
  const w = world(undefined, { ...(changes === undefined ? {} : { changes }), ...(notes === undefined ? {} : { notes }) });
  w.repositories[SMOKE.repository] = PINNED;
  const storeId = await firstBoot(w);
  const [diagnosis, author, reviewer] = [await identity(), await identity(), await identity()];
  const row = (who: typeof author) => ({ storeId: who.store.storageId, publicKeyRaw: who.key.raw });
  const relay = proxy();
  const port = await relay.listening;
  const sup = await supervisor(w, storeId, { settings: DIAGNOSIS, worker: row(diagnosis), author: { settings: AUTHOR, worker: row(author) }, ...(reviews === "none" ? {} : { review: { ...(reviews === "on" ? { settings: REVIEW } : {}), worker: row(reviewer) } }) }, undefined, undefined, { ...(cardPaths === undefined ? {} : { cardPaths }), ...(notes === undefined ? {} : { changeNotes: notes }) });
  relay.target.port = sup.port;
  const [writing, reviewing] = [workerExecutor(w, port, author, AUTHORING), workerExecutor(w, port, reviewer, REVIEWING)];
  bodyInit(w);
  sessionExecutor(w, port);
  await running(sup);
  const said = async (jobId: string) => {
    const outputs = () => sup.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
    await until(() => outputs().length > 0, "답", 45_000);
    return sup.front.textIn(outputs()[0]!);
  };
  const runs = () => {
    const read = sup.ledger.listRuns();
    if (!read.known) throw new Error("실행");
    return read.value;
  };
  const published = () => sup.front.received.all().filter((e) => e.header.action === "publication_candidate");
  return { w, sup, writing, reviewing, said, runs, published, answers: (name: string) => modelResults(w).filter((r) => r.name === name).map(textOf) };
}

test("작성이 낸 묶음이 바이트까지 그대로 리뷰어에게 가고, 그 묶음의 판정과 지적의 수만 돌아온다. 한도로 끝난 리뷰도 다음 부탁의 자리를 막지 않는다", async () => {
  const s = await scene({ changes: "publish" });
  const reads = s.sup.credentialReads.length;
  const input = await s.sup.front.submit([ask("README의 인사말을 고친다"), RESULT, ASK_REVIEW, RESULT, SAY]);
  expect(await s.said(input.jobId)).toBe("답: ok");
  const bundle = s.writing.file("bundle.bin");
  expect(Buffer.compare(s.reviewing.file("input.bin"), bundle)).toBe(0);
  expect(JSON.parse(s.reviewing.received())).toEqual({ format: "olive-review-request/v1", kind: "self_review", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: PINNED.tree, bundle_digest: sha256(bundle), request: "README의 인사말을 고친다" });
  expect(s.answers("start_worker")[1]).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
  expect(s.answers("worker_result").at(-1)).toEqual({ outcome: "ok", tool: "worker_result", ref: expect.any(String), review: { state: "reviewed", verdict: "changes_requested", findings: 1, severities: { P0: 0, P1: 1, P2: 0, P3: 0 } } });

  const [writing, reviewing] = (["code_author", "pr_review"] as const).map((role) => s.runs().filter((run) => run.role === role));
  const usage = () => s.sup.log.all().filter((e) => e.event === "role_usage").map((e) => e.fields);
  expect(usage()).toEqual([
    { runId: writing![0]!.runId, role: "code_author", used: 184230, responses: 9, output: 4120 },
    { runId: reviewing![0]!.runId, role: "pr_review", used: 9051, responses: 1, output: 840 },
  ]);
  expect([writing!.length, reviewing!.map(({ snapshotDigest, state }) => [snapshotDigest, state])]).toEqual([1, [[sha256(bundle), "finalized"]]]);
  const { ref } = s.answers("start_worker")[1] as { ref: string };
  expect(s.sup.ledger.readToolRequest({ owner: input.jobId, ref })).toMatchObject({ known: true, value: { dedupeKey: `start_worker:${input.jobId}:review:${writing![0]!.runId}:1` } });
  // 가짜 값이다: 계정 파일을 읽지 않았고 그 값도 아니다.
  expect([s.reviewing.credential().includes(SECRET), s.sup.credentialReads.length]).toEqual([false, reads]);
  expect(s.sup.log.all().filter((e) => e.event === "review_tools" || e.event === "bundle").map((e) => ({ ...e.fields, connection: 0, runId: 0 }))).toMatchObject([{ linked: true, reviewExecutors: 1 }, { kind: "written" }]);
  expect(JSON.stringify(s.sup.log.all())).not.toContain("인사말");

  const limited = await s.sup.front.submit([ask("한도에 걸리는 부탁"), RESULT, ASK_REVIEW, RESULT, SAY]);
  expect(await s.said(limited.jobId)).toBe("답: ok");
  expect(s.answers("worker_result").at(-1)).toMatchObject({ review: { state: "failed", stage: "reviewer", reason: "rate_limit", limit_opens: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d\(한국 시간\)쯤$/) } });
  expect(usage().at(-1)).toMatchObject({ role: "pr_review", used: 9051, responses: 1, output: 840 });
  expect(usage()).toHaveLength(4);
  expect(s.runs().filter((run) => run.role === "pr_review").map((run) => run.state)).toEqual(["finalized", "finalized"]);
}, 120_000);

test("환경이 없는 감독은 리뷰 실행기가 등록돼 있어도 답의 바이트, 장부의 줄, 현관에 보내는 종류가 리뷰를 모르는 감독과 같다", async () => {
  const seen = [];
  for (const reviews of ["none", "registered"] as const) {
    const s = await scene({ reviews, changes: "publish" });
    const input = await s.sup.front.submit([ask("통과할 인사말"), RESULT, ASK_REVIEW, PUBLISH, SAY]);
    await s.said(input.jobId);
    const [, ...asked] = modelResults(s.w).filter((r) => r.name === "start_worker" || r.name === "request_publication").map((r) => r.answer!.result!.content[0]!.text);
    expect([reviews, asked]).toEqual([reviews, [
      '{"outcome":"refused","tool":"start_worker","reason":"unknown_field","field":"ref"}',
      '{"outcome":"refused","tool":"request_publication","reason":"unknown_tool","field":null}',
    ]]);
    const [run, ...others] = s.runs().filter(({ role }) => role !== null);
    expect([reviews, others, s.sup.ledger.listWaitingToolRequests(), s.reviewing.launcher.spawned]).toEqual([reviews, [], { known: true, value: [] }, 0]);
    seen.push({
      run: [run!.role, run!.budgetLeft, run!.deadlineAt! - run!.createdAt],
      sent: [...new Set(s.sup.front.received.all().map((e) => e.header.action))].sort(),
      logged: [...new Set(s.sup.log.all().map((e) => e.event))].filter((event) => /review|pull|publication|bundle/.test(event)),
    });
    await cleanUp();
  }
  expect(seen[1]).toEqual(seen[0]!);
  expect(seen[1]!.logged).toEqual([]);
}, 240_000);

const PUBLISH = ["request_publication", { ref: "$first" }];
// 관리자가 이 말에서 PR을 부탁했다. 이 글이 없으면 통과한 변경도 나가지 않는다.
const ASKED = "인사말을 고쳐서 PR로 올려 줘";
const linked = (s: Awaited<ReturnType<typeof scene>>) => s.sup.log.all().filter((e) => e.event === "publication_tool").map((e) => e.fields);

test("두 영수증이 같은 묶음에 있는 변경만 후보 하나로 나가고, 같은 부름을 다시 해도 하나다. 리뷰가 없거나 통과가 아니거나 다른 묶음의 것이거나 검증이 없으면 까닭만 돌아온다", async () => {
  const s = await scene({ changes: "publish" });
  expect(linked(s)).toEqual([{ linked: true }]);
  const refused = async (calls: unknown[][]) => {
    const input = await s.sup.front.submit([...calls, SAY]);
    await s.said(input.jobId);
    expect(s.published()).toEqual([]);
    return s.answers("request_publication").at(-1);
  };
  const no = (reason: string, field: string | null = null) => ({ outcome: "refused", tool: "request_publication", reason, field, detail: expect.anything() });
  // 리뷰를 맡기지 않은 변경. 승인했다는 칸은 받지 않는다.
  expect(await refused([ask("통과할 인사말"), RESULT, ["request_publication", { ref: "$first", approved: true }]])).toEqual({ ...no("unknown_field", "approved"), detail: null });
  expect(await refused([ask("통과할 인사말"), RESULT, PUBLISH])).toEqual({ ...no("review_missing"), detail: null });
  expect(await refused([ask("고칠 점이 있는 인사말"), RESULT, ASK_REVIEW, RESULT, PUBLISH])).toMatchObject({ outcome: "refused", reason: "changes_requested" });
  expect(await refused([ask("다른 묶음의 영수증"), RESULT, ASK_REVIEW, RESULT, PUBLISH])).toMatchObject({ outcome: "refused", reason: "review_rejected" });
  expect(await refused([ask("실패하는 부탁"), RESULT, PUBLISH])).toMatchObject({ outcome: "refused", reason: "not_changed" });

  // 모든 것이 통과했지만 관리자의 말에 PR 부탁이 없다. 까닭은 기록에서 이름으로 셀 수 있다.
  expect(await refused([ask("통과할 인사말"), RESULT, ASK_REVIEW, RESULT, PUBLISH])).toEqual({ ...no("pr_not_asked"), detail: null });
  expect(s.sup.log.all().filter((e) => e.event === "tool_call" && e.fields.answer === "refused:pr_not_asked")).toMatchObject([{ fields: { kind: "answer", tool: "request_publication", outcome: "written" } }]);

  const input = await s.sup.front.submit([ask("통과할 인사말"), RESULT, ASK_REVIEW, RESULT, PUBLISH, PUBLISH, SAY], ASKED);
  expect(await s.said(input.jobId)).toBe("답: ok");
  const bundle = s.writing.file("bundle.bin");
  const ours = s.runs().filter((run) => run.role === "code_author");
  expect(s.published().map((e) => e.body)).toEqual([expect.objectContaining({ kind: "pull_request", candidate_digest: sha256(bundle), run_id: ours.at(-1)!.runId, input_job_id: input.jobId })]);
  expect(s.answers("request_publication").slice(-2)).toEqual([1, 2].map(() => expect.objectContaining({ outcome: "ok", delivery: "pending" })));
  expect(Buffer.compare(await s.sup.front.bytesIn(s.published()[0]!), bundle)).toBe(0);
  expect(Buffer.from(bundle).toString("utf8")).not.toContain("역할 사용량:");
  expect(JSON.stringify([s.published(), modelResults(s.w)])).not.toContain("역할 사용량:");
  expect(JSON.stringify(s.sup.log.all())).not.toContain("올려 줘");
}, 180_000);

test("확인 카드로 물을 파일이 든 변경: 켠 감독은 두 실행기에 표시를 싣고 그 묶음 그대로 후보를 낸다. 끈 감독은 실행기가 그런 묶음을 내도 변경으로 받지 않고 후보도 내지 않는다", async () => {
  const calls = [ask("통과할 규칙 글"), RESULT, ASK_REVIEW, RESULT, PUBLISH, SAY];
  const on = await scene({ changes: "publish", cardPaths: true });
  const input = await on.sup.front.submit(calls, ASKED);
  expect(await on.said(input.jobId)).toBe("답: ok");
  expect([on.writing, on.reviewing].map((role) => JSON.parse(role.received()).card_paths)).toEqual(["on", "on"]);
  const bundle = on.writing.file("bundle.bin");
  expect(Buffer.from(bundle).includes('"path":"AGENTS.md"')).toBe(true);
  expect(on.published().map((e) => e.body)).toEqual([expect.objectContaining({ kind: "pull_request", candidate_digest: sha256(bundle), input_job_id: input.jobId })]);
  expect(on.answers("request_publication")).toEqual([expect.objectContaining({ outcome: "ok", delivery: "pending" })]);
  expect(Buffer.compare(await on.sup.front.bytesIn(on.published()[0]!), bundle)).toBe(0);
  await cleanUp();

  const off = await scene({ changes: "publish" });
  const same = await off.sup.front.submit([ask("통과할 규칙 글"), RESULT, PUBLISH, SAY]);
  await off.said(same.jobId);
  expect(Object.hasOwn(JSON.parse(off.writing.received()), "card_paths")).toBe(false);
  expect(off.answers("worker_result").at(-1)).toMatchObject({ change: { state: "unverified", reason: "bundle_rejected" } });
  expect([off.answers("request_publication"), off.published()]).toMatchObject([[{ outcome: "refused", reason: "protected_path", detail: "agents.md" }], []]);
}, 180_000);

test("고친 내용의 글을 켜도 자체 리뷰의 부탁은 칸과 값이 그대로이고 게시 후보는 묶음 그대로이며, 본체를 시키는 글은 작성 결과의 답 하나에만 있다", async () => {
  const s = await scene({ changes: "publish", notes: true });
  const brief = "통과할 설명 글";
  const input = await s.sup.front.submit([ask(brief), RESULT, ASK_REVIEW, RESULT, PUBLISH, SAY], ASKED);
  expect(await s.said(input.jobId)).toBe("답: ok");
  const bundle = s.writing.file("bundle.bin");
  expect(JSON.parse(s.reviewing.received())).toEqual({ format: "olive-review-request/v1", kind: "self_review", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: PINNED.tree, bundle_digest: sha256(bundle), request: brief });
  expect(s.published().map((e) => e.body)).toEqual([expect.objectContaining({ kind: "pull_request", candidate_digest: sha256(bundle), input_job_id: input.jobId })]);
  expect(Buffer.compare(await s.sup.front.bytesIn(s.published()[0]!), bundle)).toBe(0);
  const told = modelResults(s.w).filter((note) => JSON.stringify(note).includes(ORDERS.title)).map(({ name }) => name);
  const [first, last] = [s.answers("worker_result").find(({ outcome }) => outcome === "ok"), s.answers("worker_result").at(-1)];
  expect([told, first, last]).toMatchObject([["worker_result"], { change: { state: "changed", author_notes: { title: ORDERS.title } } }, { review: { state: "reviewed", verdict: "pass" } }]);
  expect(JSON.stringify([s.sup.log.all(), s.published()])).not.toContain(ORDERS.title);
}, 120_000);

test("감독만 켜고 본체를 켜지 않으면 자체 리뷰의 부탁과 게시 도구를 연결기가 거절하고 리뷰 실행이 생기지 않는다", async () => {
  const s = await scene();
  const input = await s.sup.front.submit([ask("통과할 인사말"), RESULT, ASK_REVIEW, PUBLISH, SAY]);
  await s.said(input.jobId);
  const errors = (name: string) => modelResults(s.w).filter((r) => r.name === name).map((r) => r.answer?.error?.message);
  expect([linked(s), s.published(), errors("start_worker"), errors("request_publication")]).toEqual([[{ linked: true }], [], [undefined, "unknown tool"], ["unknown tool"]]);
  expect([s.runs().filter((run) => run.role === "pr_review"), s.reviewing.launcher.spawned]).toEqual([[], 0]);
}, 120_000);
