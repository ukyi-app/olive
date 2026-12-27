// 자체 리뷰 부탁 한 바퀴의 종단 시험: 작성이 낸 변경을 같은 입력의 start_worker {role, ref}로 맡긴다 → 접수, 배정, 묶음을 붙인 시작 → 실제 리뷰 실행기(상호 TLS)가
// 질문, 묶음, 자격을 받아 띄움 → worker_result의 판정. 가짜는 author-roundtrip.test.ts와 같고 리뷰 프로그램(fake-review.ts)을 더한다. 역할 표가 비워 둔 방식은
// 이 시험의 조립에서만 연다. 통과한 변경의 게시(request_publication)도 여기서 본다: 두 영수증을 만드는 길이 같다.
import { afterEach, expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitTreeSha } from "../../src/author/git-object.ts";
import { TARGETS } from "../../src/author/request.ts";
import { createArtifactSpool } from "../../src/executor/artifact-spool.ts";
import { createBriefInbox } from "../../src/executor/brief-inbox.ts";
import { createBundleInbox } from "../../src/executor/bundle-inbox.ts";
import { createCredentialInbox } from "../../src/executor/credential-inbox.ts";
import { ExecutorLink } from "../../src/executor/link.ts";
import { createExecutorSocket } from "../../src/executor/socket.ts";
import { ExecutorStore } from "../../src/executor/store.ts";
import { WorkerExecutor } from "../../src/executor/worker.ts";
import { createTlsClient } from "../../src/transport/tls-client.ts";
import { FakeCleanup, FakeSpace, POD_UID, recordingLauncher, scratch } from "../executor/support.ts";
import { executorKey, loopbackTime } from "../supervisor/runtime/boot-world.ts";
import { SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { BASE } from "./fake-author.ts";
import { AUTHOR_TARGET, bodyInit, cleanUp, cleanups, firstBoot, HOST, modelResults, POLICY, proxy, REVIEWER_TARGET, running, SECRET, sessionExecutor, sha256, supervisor, textOf, until, type World, world } from "./session-world.ts";

afterEach(cleanUp);

const PROFILE = "profile-1";
const DIAGNOSIS = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: PROFILE };
const AUTHOR = { assignDeadlineMs: 45 * 60_000, runTokens: 1_000_000 };
const REVIEW = { assignDeadlineMs: 25 * 60_000, runTokens: 300_000 };
const SMOKE = TARGETS["homelab-smoke"];
const PINNED = { state: "pinned", repository_id: SMOKE.id, commit: "c".repeat(40), tree: gitTreeSha(BASE) };
const ask = (brief: string) => ["start_worker", { role: "code_author", target: "homelab-smoke", task: { purpose: "change", brief } }];
const ASK_REVIEW = ["start_worker", { role: "pr_review", ref: "$ref" }];
const RESULT = ["worker_result", { ref: "$ref" }, ["result_not_ready", "result_cleanup_pending"]];
const SAY = ["request_reply", { text: "답: $said" }];

async function identity() {
  return { store: await ExecutorStore.open(scratch(), { now: loopbackTime().wall }), key: executorKey() };
}

const AUTHORING = { role: "code_author", instance: "2", target: AUTHOR_TARGET, program: "fake-author.ts", env: "CLAUDE_CODE_OAUTH_TOKEN", profile: { artifact: "bytes" } } as const;
const REVIEWING = { role: "pr_review", instance: "3", target: REVIEWER_TARGET, program: "fake-review.ts", env: "OLIVE_REVIEWER_TOKEN", profile: { inputFile: "bundle" } } as const;

function workerExecutor(w: World, port: number, { store, key }: Awaited<ReturnType<typeof identity>>, as: typeof AUTHORING | typeof REVIEWING) {
  const time = loopbackTime();
  const cwd = scratch("olive-worker-cwd-");
  const cleaner = new FakeCleanup();
  const launcher = recordingLauncher(cleaner);
  const briefs = createBriefInbox();
  const bundles = as.role === "pr_review" ? { bundles: createBundleInbox() } : {};
  let link: ExecutorLink | null = null;
  const credentials = createCredentialInbox({ epoch: () => link?.epoch() ?? null });
  const bundle = join(cwd, "bundle.bin");
  const worker = new WorkerExecutor({
    instance: as.instance,
    profile: { role: as.role, revision: PROFILE, program: process.execPath, argv: [join(import.meta.dir, as.program)], cwd, env: { LANG: "C.UTF-8" }, credentialEnv: as.env, stdin: "brief", ...as.profile },
    policyRevision: POLICY,
    store,
    signingKey: key.privateKey,
    supervisorKey: createPublicKey(w.keys.v1.publicKey.export({ type: "spki", format: "pem" }).toString()),
    credentials,
    briefs,
    ...bundles,
    artifacts: createArtifactSpool((store as unknown as { dir: string }).dir),
    cleanup: cleaner,
    space: new FakeSpace(),
    launcher: {
      run: async (plan, signal, hooks) => {
        // 같은 컨테이너의 띄우기는 묶음 파일을 받지 않는다(launcher.ts). 대리가 하는 쓰기를 여기서 한다.
        const { inputFile, ...rest } = hooks;
        if (inputFile !== undefined) writeFileSync(join(cwd, "input.bin"), inputFile);
        return { ...(await launcher.run(plan, signal, rest)), ...(existsSync(bundle) ? { artifact: new Uint8Array(readFileSync(bundle)) } : {}) };
      },
    },
    podUid: POD_UID,
    log: () => {},
    now: time.wall,
    drainMs: 100,
  });
  link = new ExecutorLink(worker, { now: time.wall });
  const own = w.pki.executor({ uris: [`spiffe://olive.internal/ns/${as.target.namespace}/executor/${as.target.target}`] });
  const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: own.pem, privateKeyPem: own.keyPem, trustBundlePem: w.pki.ca.pem }, now: time.wall });
  const timer = { set: (fire: () => void, ms: number) => time.setTimer(ms, fire), clear: (handle: unknown) => (handle as () => void)() };
  const made = createExecutorSocket({ client, link, inbox: credentials, briefs, ...bundles, policy: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 }, receive: { maxQueuedBytes: 262_144 }, timer, random: () => 0, expiry: { now: time.wall, timer }, onEvent: () => {} });
  if (!made.ok) throw new Error(made.reason);
  let cancelTick = () => {};
  const tick = () => {
    link.tick();
    worker.tick();
    cancelTick = time.setTimer(100, tick);
  };
  cleanups.push(async () => {
    cancelTick();
    made.socket.stop();
    client.close();
    for (const child of cleaner.children) child.signal("SIGKILL");
    await Promise.all([...cleaner.children].map((child) => child.exited));
  });
  made.socket.start();
  tick();
  return { launcher, file: (name: string) => new Uint8Array(readFileSync(join(cwd, name))), received: () => readFileSync(join(cwd, "received-request.bin"), "utf8"), credential: () => readFileSync(join(cwd, "received-credential.txt"), "utf8") };
}

async function scene(admitted: boolean, { reviews = true, changes }: { readonly reviews?: boolean; readonly changes?: "publish" } = {}) {
  const w = world(undefined, changes === undefined ? {} : { changes });
  w.repositories[SMOKE.repository] = PINNED;
  const storeId = await firstBoot(w);
  const [diagnosis, author, reviewer] = [await identity(), await identity(), await identity()];
  const row = (who: typeof author) => ({ storeId: who.store.storageId, publicKeyRaw: who.key.raw });
  const relay = proxy();
  const port = await relay.listening;
  const sup = await supervisor(w, storeId, { settings: DIAGNOSIS, worker: row(diagnosis), author: { settings: AUTHOR, worker: row(author) }, ...(reviews ? { review: { settings: REVIEW, worker: row(reviewer), admitted } } : {}) });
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
  const s = await scene(true, { changes: "publish" });
  const reads = s.sup.credentialReads.length;
  const input = await s.sup.front.submit([ask("README의 인사말을 고친다"), RESULT, ASK_REVIEW, RESULT, SAY]);
  expect(await s.said(input.jobId)).toBe("답: ok");
  const bundle = s.writing.file("bundle.bin");
  expect(Buffer.compare(s.reviewing.file("input.bin"), bundle)).toBe(0);
  expect(JSON.parse(s.reviewing.received())).toEqual({ format: "olive-review-request/v1", kind: "self_review", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: PINNED.tree, bundle_digest: sha256(bundle), request: "README의 인사말을 고친다" });
  expect(s.answers("start_worker")[1]).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
  expect(s.answers("worker_result").at(-1)).toEqual({ outcome: "ok", tool: "worker_result", ref: expect.any(String), review: { state: "reviewed", verdict: "changes_requested", findings: 1, severities: { P0: 0, P1: 1, P2: 0, P3: 0 } } });

  const [writing, reviewing] = (["code_author", "pr_review"] as const).map((role) => s.runs().filter((run) => run.role === role));
  expect([writing!.length, reviewing!.map(({ snapshotDigest, state }) => [snapshotDigest, state])]).toEqual([1, [[sha256(bundle), "finalized"]]]);
  const { ref } = s.answers("start_worker")[1] as { ref: string };
  expect(s.sup.ledger.readToolRequest({ owner: input.jobId, ref })).toMatchObject({ known: true, value: { dedupeKey: `start_worker:${input.jobId}:review:${writing![0]!.runId}:1` } });
  // 가짜 값이다: 계정 파일을 읽지 않았고 그 값도 아니다.
  expect([s.reviewing.credential().includes(SECRET), s.sup.credentialReads.length]).toEqual([false, reads]);
  expect(s.sup.log.all().filter((e) => e.event === "review_tools" || e.event === "bundle").map((e) => ({ ...e.fields, connection: 0, runId: 0 }))).toMatchObject([{ linked: true, reviewExecutors: 1 }, { kind: "written" }]);
  expect(JSON.stringify(s.sup.log.all())).not.toContain("인사말");

  const limited = await s.sup.front.submit([ask("한도에 걸리는 부탁"), RESULT, ASK_REVIEW, RESULT, SAY]);
  expect(await s.said(limited.jobId)).toBe("답: ok");
  expect(s.answers("worker_result").at(-1)).toMatchObject({ review: { state: "failed", stage: "reviewer", reason: "usage_limit" } });
  expect(s.runs().filter((run) => run.role === "pr_review").map((run) => run.state)).toEqual(["finalized", "finalized"]);
}, 120_000);

test("역할 표가 방식을 비워 둔 지금은 켜도 접수가 거절하고 리뷰 실행을 만들지 않는다", async () => {
  const s = await scene(false, { changes: "publish" });
  const input = await s.sup.front.submit([ask("README의 인사말을 고친다"), RESULT, ASK_REVIEW, SAY]);
  expect(await s.said(input.jobId)).toBe("답: account_not_allowed");
  expect([s.runs().map((run) => run.role).filter((role) => role === "pr_review"), s.sup.ledger.listWaitingToolRequests(), s.reviewing.launcher.spawned]).toEqual([[], { known: true, value: [] }, 0]);
}, 120_000);

const PUBLISH = ["request_publication", { ref: "$first" }];
const linked = (s: Awaited<ReturnType<typeof scene>>) => s.sup.log.all().filter((e) => e.event === "publication_tool").map((e) => e.fields);

test("두 영수증이 같은 묶음에 있는 변경만 후보 하나로 나가고, 같은 부름을 다시 해도 하나다. 리뷰가 없거나 통과가 아니거나 다른 묶음의 것이거나 검증이 없으면 까닭만 돌아온다", async () => {
  const s = await scene(true, { changes: "publish" });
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

  const input = await s.sup.front.submit([ask("통과할 인사말"), RESULT, ASK_REVIEW, RESULT, PUBLISH, PUBLISH, SAY]);
  expect(await s.said(input.jobId)).toBe("답: ok");
  const bundle = s.writing.file("bundle.bin");
  const ours = s.runs().filter((run) => run.role === "code_author");
  expect(s.published().map((e) => e.body)).toEqual([expect.objectContaining({ kind: "pull_request", candidate_digest: sha256(bundle), run_id: ours.at(-1)!.runId, input_job_id: input.jobId })]);
  expect(s.answers("request_publication").slice(-2)).toEqual([1, 2].map(() => expect.objectContaining({ outcome: "ok", delivery: "pending" })));
  expect(Buffer.compare(await s.sup.front.bytesIn(s.published()[0]!), bundle)).toBe(0);
}, 180_000);

test("자체 리뷰를 켜지 않은 감독은 게시 도구를 모르는 도구로 거절하고 후보를 내지 않는다", async () => {
  const s = await scene(false, { reviews: false, changes: "publish" });
  const input = await s.sup.front.submit([ask("통과할 인사말"), RESULT, PUBLISH, SAY]);
  await s.said(input.jobId);
  expect([linked(s), s.published(), s.answers("request_publication")]).toEqual([[], [], [expect.objectContaining({ reason: "unknown_tool" })]]);
}, 120_000);

test("감독만 켜고 본체를 켜지 않으면 자체 리뷰의 부탁과 게시 도구를 연결기가 거절하고 리뷰 실행이 생기지 않는다", async () => {
  const s = await scene(true);
  const input = await s.sup.front.submit([ask("통과할 인사말"), RESULT, ASK_REVIEW, PUBLISH, SAY]);
  await s.said(input.jobId);
  const errors = (name: string) => modelResults(s.w).filter((r) => r.name === name).map((r) => r.answer?.error?.message);
  expect([linked(s), s.published(), errors("start_worker"), errors("request_publication")]).toEqual([[{ linked: true }], [], [undefined, "unknown tool"], ["unknown tool"]]);
  expect([s.runs().filter((run) => run.role === "pr_review"), s.reviewing.launcher.spawned]).toEqual([[], 0]);
}, 120_000);
