// 작성 부탁 한 바퀴의 종단 시험: 가짜 현관의 말 → 실제 감독 → 실제 세션 실행기·본체 init·MCP 연결기 프로세스 → 가짜 모델의 start_worker →
// 접수·배정·자격·부탁의 전달 → 실제 작업자 실행기(상호 TLS) → 결과와 묶음의 보고·보관 → worker_result의 상태. 가짜는 diagnosis-roundtrip.test.ts와 같고,
// 더하는 것은 작성 프로그램(fake-author.ts)과 저장소의 기준에 답하는 현관이다. 모델도 GitHub도 부르지 않는다.
import { afterEach, expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitTreeSha } from "../../src/author/git-object.ts";
import { TARGETS } from "../../src/author/request.ts";
import { createArtifactSpool } from "../../src/executor/artifact-spool.ts";
import { createBriefInbox } from "../../src/executor/brief-inbox.ts";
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
import { ACCOUNT, AUTHOR_TARGET, bodyInit, cleanUp, cleanups, firstBoot, HOST, modelResults, POLICY, proxy, running, SECRET, sessionExecutor, sha256, supervisor, textOf, until, type World, world } from "./session-world.ts";

afterEach(cleanUp);

const PROFILE = "profile-1";
const DIAGNOSIS = { programLimitMs: 300_000, assignDeadlineMs: 420_000, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: PROFILE };
const AUTHOR = { assignDeadlineMs: 45 * 60_000, runTokens: 1_000_000 };
const SMOKE = TARGETS["homelab-smoke"];
const PINNED = { state: "pinned", repository_id: SMOKE.id, commit: "c".repeat(40), tree: gitTreeSha(BASE) };
const ask = (brief: string) => ["start_worker", { role: "code_author", target: "homelab-smoke", task: { purpose: "change", brief } }];
const RESULT = ["worker_result", { ref: "$ref" }, ["result_not_ready", "result_cleanup_pending"]];
const SAY = ["request_reply", { text: "답: $said" }];

async function identity() {
  return { store: await ExecutorStore.open(scratch(), { now: loopbackTime().wall }), key: executorKey() };
}

function authorExecutor(w: World, port: number, { store, key }: Awaited<ReturnType<typeof identity>>) {
  const time = loopbackTime();
  const cwd = scratch("olive-author-cwd-");
  const cleaner = new FakeCleanup();
  const launcher = recordingLauncher(cleaner);
  const briefs = createBriefInbox();
  let link: ExecutorLink | null = null;
  const credentials = createCredentialInbox({ epoch: () => link?.epoch() ?? null });
  const bundle = join(cwd, "bundle.bin");
  const worker = new WorkerExecutor({
    instance: "2",
    profile: { role: "code_author", revision: PROFILE, program: process.execPath, argv: [join(import.meta.dir, "fake-author.ts")], cwd, env: { LANG: "C.UTF-8" }, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN", stdin: "brief", artifact: "bytes" },
    policyRevision: POLICY,
    store,
    signingKey: key.privateKey,
    supervisorKey: createPublicKey(w.keys.v1.publicKey.export({ type: "spki", format: "pem" }).toString()),
    credentials,
    briefs,
    artifacts: createArtifactSpool((store as unknown as { dir: string }).dir),
    cleanup: cleaner,
    space: new FakeSpace(),
    launcher: { run: async (plan, signal, hooks) => ({ ...(await launcher.run(plan, signal, hooks)), ...(existsSync(bundle) ? { artifact: new Uint8Array(readFileSync(bundle)) } : {}) }) },
    podUid: POD_UID,
    log: () => {},
    now: time.wall,
    drainMs: 100,
  });
  link = new ExecutorLink(worker, { now: time.wall });
  const own = w.pki.executor({ uris: [`spiffe://olive.internal/ns/${AUTHOR_TARGET.namespace}/executor/${AUTHOR_TARGET.target}`] });
  const client = createTlsClient({ address: HOST, port, supervisorDnsName: SUPERVISOR_DNS, supervisorUri: SUPERVISOR_URI, material: { certificatePem: own.pem, privateKeyPem: own.keyPem, trustBundlePem: w.pki.ca.pem }, now: time.wall });
  const timer = { set: (fire: () => void, ms: number) => time.setTimer(ms, fire), clear: (handle: unknown) => (handle as () => void)() };
  const made = createExecutorSocket({ client, link, inbox: credentials, briefs, policy: { initialDelayMs: 50, maxDelayMs: 200, multiplier: 2, jitterRatio: 0 }, receive: { maxQueuedBytes: 262_144 }, timer, random: () => 0, expiry: { now: time.wall, timer }, onEvent: () => {} });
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
  return { launcher, received: () => readFileSync(join(cwd, "received-request.bin"), "utf8"), credential: () => readFileSync(join(cwd, "received-credential.txt"), "utf8") };
}

async function scene(base: object = PINNED) {
  const w = world();
  w.repositories[SMOKE.repository] = base;
  const storeId = await firstBoot(w);
  const [diagnosis, author] = [await identity(), await identity()];
  const row = (who: typeof author) => ({ storeId: who.store.storageId, publicKeyRaw: who.key.raw });
  const relay = proxy();
  const port = await relay.listening;
  const sup = await supervisor(w, storeId, { settings: DIAGNOSIS, worker: row(diagnosis), author: { settings: AUTHOR, worker: row(author) } });
  relay.target.port = sup.port;
  const worker = authorExecutor(w, port, author);
  bodyInit(w);
  sessionExecutor(w, port);
  await running(sup);
  const said = async (jobId: string) => {
    const outputs = () => sup.front.received.all().filter((e) => e.header.action === "reply_candidate" && (e.body as { input_job_id?: unknown }).input_job_id === jobId);
    await until(() => outputs().length > 0, "답", 30_000);
    return sup.front.textIn(outputs()[0]!);
  };
  const asked = () => sup.front.received.all().filter((e) => e.header.action === "base_lookup").map((e) => e.body);
  return { w, sup, worker, asked, said, answers: (name: string) => modelResults(w).filter((r) => r.name === name).map(textOf) };
}

test("고치는 부탁 하나: 감독이 고정한 기준과 글이 작성 프로그램에 닿고, 보관한 묶음이 영수증과 맞아 changed로 답한다. 글은 기록에 없다", async () => {
  const s = await scene();
  const reads = s.sup.credentialReads.length;
  const input = await s.sup.front.submit([ask("README의 인사말을 고친다"), RESULT, SAY]);
  expect(await s.said(input.jobId)).toBe("답: ok");
  expect(s.answers("start_worker")).toEqual([{ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" }]);
  expect(JSON.parse(s.worker.received())).toEqual({ format: "olive-author-request/v1", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: gitTreeSha(BASE), request: "README의 인사말을 고친다" });
  const last = s.answers("worker_result").at(-1);
  expect(last).toEqual({ outcome: "ok", tool: "worker_result", ref: expect.any(String), change: { state: "changed", bundle_digest: expect.stringMatching(/^[0-9a-f]{64}$/), changed_files: 1, verification: "passed" } });
  expect(s.asked()).toEqual([{ repository: SMOKE.repository }]);
  // 도구가 도는 컨테이너에는 계정 파일의 값이 가지 않는다. 장부의 참조는 실제로 간 값의 digest다.
  const token = s.worker.credential();
  expect([token.startsWith("sk-ant-oat01-"), token.includes(SECRET), s.sup.credentialReads.length]).toEqual([true, false, reads]);
  const runs = s.sup.ledger.listRuns();
  expect(runs.known && runs.value.filter(({ role }) => role === "code_author").map(({ credential }) => credential)).toEqual([{ ...ACCOUNT, revision: "placeholder", digest: sha256(token) }]);
  expect(JSON.stringify(s.sup.log.all())).not.toContain(token);
  expect(s.sup.log.all().filter((e) => e.event === "author_tools").map((e) => e.fields)).toEqual([{ linked: true, authorExecutors: 1 }]);
  expect(JSON.stringify(s.sup.log.all())).not.toContain("인사말");
  // 자리를 놓고 다음 부탁이 끝까지 간다.
  // 가리킨 것이 진단이 아니어도(앞 작성의 참조) 고치는 일은 막히지 않는다. 칸은 본체에서 감독까지 그대로 간다.
  const [, args] = ask("실패하는 부탁") as [string, object];
  const next = await s.sup.front.submit([["start_worker", { ...args, diagnosis_ref: "$ref" }], RESULT, SAY]);
  expect(await s.said(next.jobId)).toBe("답: ok");
  expect(s.answers("start_worker").at(-1)).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment", diagnosis_link: "not_linked" });
  expect(s.answers("worker_result").at(-1)).toMatchObject({ change: { state: "failed", stage: "verify", reason: "command_failed", details: { code: "1" }, words: [] } });
}, 60_000);

test("현관이 기준을 읽지 못했다고 답하면 부탁을 적지 않고 그 까닭으로 거절한다", async () => {
  const s = await scene({ state: "unavailable", reason: "read_failed" });
  const input = await s.sup.front.submit([ask("README의 인사말을 고친다"), SAY]);
  expect(await s.said(input.jobId)).toBe("답: base_unavailable");
  expect(s.sup.log.all().filter((e) => e.event === "author_base").map((e) => e.fields)).toEqual([{ kind: "unavailable", why: "read_failed" }]);
  expect(s.sup.ledger.listWaitingToolRequests()).toEqual({ known: true, value: [] });
  expect(s.worker.launcher.spawned).toBe(0);
}, 60_000);
