// 격리 읽기 배정(src/supervisor/runtime/reader-assign.ts)과 그 접수, 작성과의 배타, 결과 읽기. 실제 임시 장부, 실제 질문 보관소, 실제 처리기와 잇기 조각, 실제 배정 박자로
// 돈다. 가짜는 시계, 붙어 있는 실행기, 저장소의 기준, 계정 파일, 보내기다. 역할 프로그램까지의 길은 test/e2e/reader-roundtrip.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { TARGETS } from "../../../src/author/request.ts";
import { type Envelope, executorName, type Result, resultDigest, sealEnvelope } from "../../../src/contract/v1/index.ts";
import type { Ledger, Run } from "../../../src/ledger/index.ts";
import { settingsFromEnv, SUPERVISOR_ENV } from "../../../src/main/supervisor.ts";
import { READER_LIMITS } from "../../../src/reader/limits.ts";
import { readRequest, TARGET_KINDS } from "../../../src/reader/request.ts";
import { failedResult, readResult } from "../../../src/reader/role-result.ts";
import { checkResult } from "../../../src/reader/result.ts";
import { READ_TARGETS } from "../../../src/reader/targets.ts";
import type { CredentialFiles } from "../../../src/supervisor/accounts/credential-ref.ts";
import type { AccountRef } from "../../../src/supervisor/accounts/fixed.ts";
import { type AssignLoopPolicy, type AssignLoopPorts, assignAndStartTick } from "../../../src/supervisor/dispatch/assign-loop.ts";
import { borrowRoleCredential, roleCredentialPort } from "../../../src/supervisor/dispatch/role-credential.ts";
import type { RepositoryBaseRead } from "../../../src/supervisor/frontdoor/repository-base.ts";
import { ROLE_POLICIES } from "../../../src/supervisor/roles/policy.ts";
import { authorFactSource, authorPort, withAuthor, withAuthorPolicy } from "../../../src/supervisor/runtime/author-assign.ts";
import { DIAGNOSIS_ENV, diagnosisFactSource, diagnosisToolPolicy, withDiagnosis } from "../../../src/supervisor/runtime/diagnosis-assign.ts";
import { READER_DEADLINE_MIN_MS, READER_SNAPSHOT_DIGEST, readerFactSource, readerPort, readerSettingsFit, withReader } from "../../../src/supervisor/runtime/reader-assign.ts";
import { briefReader, createToolPorts, type ToolAdapterDeps } from "../../../src/supervisor/runtime/tools-adapter.ts";
import { createWorkerWiring } from "../../../src/supervisor/runtime/worker-tool-wiring.ts";
import type { Origin } from "../../../src/supervisor/scheduler/queue.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { resultBody, storeResult } from "../../../src/supervisor/scheduler/result-store.ts";
import { answer, batch } from "../../reader/role-support.ts";
import { encode } from "../../reader/support.ts";
import { beginSession, digest, from, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { executorKey } from "./boot-world.ts";

const MINUTE = 60_000;
const READER = { assignDeadlineMs: 8 * MINUTE, runTokens: 200_000 };
const AUTHOR = { assignDeadlineMs: 45 * MINUTE, runTokens: 100_000 };
const DIAGNOSIS = { programLimitMs: 5 * MINUTE, assignDeadlineMs: 7 * MINUTE, runTokens: 200_000, outputTokens: 12_000, queryLimit: 60, requestTokens: 200_000, briefProfile: "profile-1" };
const SMOKE = TARGETS["homelab-smoke"];
const PINNED: RepositoryBaseRead = { kind: "pinned", repository: SMOKE.repository, repositoryId: SMOKE.id, commit: "c".repeat(40), tree: "d".repeat(40) };
const SUBSCRIPTION: AccountRef = { account: "acct-a", method: "subscription" };
const REAL = "real-value-of-the-account-file";
const CREDENTIALS = { dir: "/accounts", keys: { subscription: "TOKEN" }, maxBytes: 4_096, revisionOf: () => "rev-1" };
const originOf = (source: string): Origin | undefined => (source === "admin" || source === "alert" ? source : undefined);
type Name = "diagnosis" | "code_author" | "isolated_reader";
const NAMES: readonly Name[] = ["diagnosis", "code_author", "isolated_reader"];
const ROWS = Object.fromEntries(NAMES.map((role, at) => [role, { target: ROLE_POLICIES[role].target!, role, instance: String(at), storage: `store-${at}`, keyId: `key-${at}`, active: true }])) as Record<Name, { target: string; role: Name; instance: string; storage: string; keyId: string; active: boolean }>;

const read = (over: Record<string, unknown> = {}) => ({ role: "isolated_reader", target: "homelab-smoke", number: 7, question: "summary", ...over });
const change = (brief = "README의 인사말을 고친다") => ({ role: "code_author", target: "homelab-smoke", task: { purpose: "change", brief } });
const diagnose = { role: "diagnosis", task: { purpose: "diagnose", brief: "왜 다시 떴나" } };
const refused = (reason: string, field: string | null = null) => ({ outcome: "refused", tool: "start_worker", reason, field });

interface Over {
  readonly source?: string;
  readonly accounts?: readonly AccountRef[];
  readonly author?: boolean;
  readonly reader?: boolean;
}
function world({ source = "admin", accounts = [SUBSCRIPTION], author: writes = true, reader: reads = true }: Over = {}) {
  const [path, dir, time] = [tempPath(), tempDir(), { at: NOW }];
  const clock = () => time.at;
  const made = createFileResultBackend({ dir, maxRecordBytes: 20_480 });
  if (made.status !== "ok") throw new Error("보관소");
  const state = { answer: PINNED, asked: 0, during: () => {}, fileReads: 0 };
  const files: CredentialFiles = {
    read: async () => {
      state.fileReads += 1;
      return { kind: "bytes", bytes: new TextEncoder().encode(REAL) };
    },
  };
  const sent: Envelope[] = [];
  const signing = executorKey().privateKey;
  const assignment = {
    allowed: NAMES.map((role) => ({ target: ROWS[role].target, roles: [role] })),
    registrations: NAMES.map((role) => ROWS[role]),
    expected: { profile_revision: "profile-1", policy_revision: "policy-1" },
  };
  const base = withDiagnosis({ assignment, accounts, plans: [], queue: { alertMaxWaitMs: MINUTE, requestBudget: { admin: 0, alert: 0 } }, originOf } as AssignLoopPolicy, DIAGNOSIS);
  const policyOf = (on: { author?: boolean; reader?: boolean }) => {
    const written = on.author === true ? withAuthor(base, AUTHOR) : base;
    return on.reader === true ? withReader(written, READER) : written;
  };
  const policy = policyOf({ author: writes, reader: reads });

  // 감독 하나가 뜬 동안 쥐는 것. 다시 뜨면 장부와 보관소만 남는다.
  // 접수의 앞 조회가 보지 못한 줄이 끼어든 틈을 만든다: 참이면 같은 키의 조회가 늘 없다고 답한다.
  const blind = { on: false };
  function boot(ledger: Ledger) {
    const seen = new Proxy(ledger, {
      get: (target, name) => {
        const value = Reflect.get(target, name, target) as unknown;
        if (name === "findToolRequest" && blind.on) return () => ({ known: true, value: null });
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const brief = briefReader(ledger, made.status === "ok" ? made.backend : (null as never));
    const ports = createToolPorts({
      ledger: seen,
      results: made.status === "ok" ? made.backend : (null as never),
      policy: writes ? withAuthorPolicy(diagnosisToolPolicy) : diagnosisToolPolicy,
      config: { purposeBriefMaxChars: 200 },
      random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
      cancel: { observe: () => {} } as unknown as ToolAdapterDeps["cancel"],
    });
    const wiring = createWorkerWiring({
      ledger,
      ports: { ...ports, ...(reads ? { reader: readerPort(ledger, { originOf, accounts }) } : {}) },
      now: clock,
      monoNow: () => 1_000,
      setTimer: () => () => {},
      programLimitMs: 300_000,
      ...(writes ? { author: { port: authorPort(ledger, brief, originOf, accounts), readBase: async () => ((state.asked += 1), state.during(), state.answer) } } : {}),
    });
    const facts = { diagnosis: diagnosisFactSource(ledger, brief, clock), code_author: authorFactSource(ledger, brief, clock, originOf), isolated_reader: readerFactSource(ledger, brief, clock, originOf) };
    const loop: AssignLoopPorts = {
      ledger,
      intake: { intakeOpen: () => ledger.intakeOpen(), stopGeneration: () => 0 },
      connections: { candidates: () => ({ known: true, value: NAMES.map((role, at) => ({ connection: at + 1, target: ROWS[role].target, principal: { kind: "worker_executor", role, instance: ROWS[role].instance, storage: ROWS[role].storage }, keyId: ROWS[role].keyId, hello: { profile_revision: "profile-1", policy_revision: "policy-1" } })) }) },
      withheld: { executors: () => ({ known: true, value: [] }) },
      facts: { facts: (request) => facts[request.role as Name].facts(request) },
      credentials: roleCredentialPort(files, CREDENTIALS),
      random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
      signer: { seal: (input) => sealEnvelope(input, signing) },
      sink: { send: async (envelope) => (sent.push(envelope), "sent") },
    };
    return { ledger, wiring, loop, facts };
  }
  let now = boot(ready(open(path, { clock })));
  const session = beginSession(now.ledger);
  const next = (from = source) => {
    const requestId = id();
    must(now.ledger.enqueueInput({ requestId, source: from, sourceRef: { ref: `inbox/${requestId}`, expiresAt: NOW + 180 * MINUTE }, receivedAt: time.at }));
    const inputs = now.ledger.listInputs();
    if (!inputs.known) throw new Error("입력");
    must(now.ledger.setProcessedSeq({ sessionId: session.sessionId, processedSeq: inputs.value.find((entry) => entry.requestId === requestId)!.seq }));
    return requestId;
  };
  let owner = next();
  const ask = async (tool: "start_worker" | "worker_status" | "worker_result", args: unknown) =>
    (await now.wiring.handlers[tool]({ runId: session.runId, session: { id: session.sessionId, generation: session.runGeneration }, inputJobId: owner, callId: id(), receivedAt: NOW }, args, 0, () => true)) as unknown as Record<string, unknown>;
  const waiting = () => {
    const rows = now.ledger.listWaitingToolRequests();
    if (!rows.known) throw new Error("대기");
    return rows.value;
  };
  const runs = (): Run[] => {
    const all = now.ledger.listRuns();
    if (!all.known) throw new Error("실행");
    return all.value.filter(({ role }) => role !== null);
  };
  const beat = async (given = policy) => {
    const result = await assignAndStartTick(now.loop, given, (time.at += 1));
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    return result;
  };
  // 도는 실행의 종료, 결과, 정리를 적어 자리를 놓는다.
  const finish = (role: Name, result: Result) => {
    const run = runs().find((row) => row.role === role && row.state === "preparing")!;
    const { runId } = run;
    const start = sent.find(({ header, body }) => header.action === "task_start" && (body as { run_id: string }).run_id === runId)!.header.request_id;
    const mine = from(run);
    must(now.ledger.applyReceipt({ action: "receipt_accepted", instruction: "task_start", receiptId: id(), runId, instructionRequestId: start, bodyDigest: digest("accepted"), now: time.at }, mine));
    must(now.ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId, exit: "completed", bodyDigest: digest("stopped"), now: time.at }, mine));
    const kept = storeResult(made.backend, { runId, owner: run.inputRequestId!, digest: resultDigest(result), body: resultBody(result), now: time.at });
    if (kept.status !== "stored") throw new Error(kept.status);
    const [reportId, requestId] = [id(), id()];
    must(now.ledger.recordReport({ reportId, action: "report_result", runId, bodyDigest: digest("report"), storedRef: kept.ref, resultDigest: resultDigest(result), signal: null, now: time.at }, mine));
    must(now.ledger.markResult({ runId, resultDigest: resultDigest(result), reportId, now: time.at }));
    must(now.ledger.recordFinalizeInstruction({ runId, requestId, stopGeneration: 0, now: time.at }));
    must(now.ledger.applyReceipt({ action: "receipt_cleaned", receiptId: id(), runId, instructionRequestId: requestId, bodyDigest: digest("cleaned"), now: time.at }, mine));
  };
  return {
    time, state, blind, dir, policy, policyOf, files, waiting, runs, beat, finish, session,
    ledger: () => now.ledger,
    facts: () => now.facts,
    owner: () => owner,
    next: (from?: string) => (owner = next(from)),
    ask,
    start: (args: unknown) => ask("start_worker", args),
    // 감독이 다시 뜬다: 메모리는 사라지고 장부 파일은 그대로다.
    restart: () => {
      now.ledger.close();
      now = boot(ready(open(path, { clock })));
    },
  };
}
type World = ReturnType<typeof world>;

const GOOD = (() => {
  const checked = checkResult(encode(answer()), batch);
  if (!checked.ok) throw new Error(checked.reason);
  return readResult({ batch, omitted: [] }, checked)!;
})();
const PLAIN: Omit<Result, "role"> = { outcome: "completed", summary: "끝났다", items: [], refs: [] };

describe("접수", () => {
  test("읽기 부탁은 저장소의 이름, 번호, 닫힌 질문만 받아 역할의 꼴로 저장하고 한 줄로 적는다", async () => {
    const w = world();
    expect(await w.start(read())).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
    const [row] = w.waiting();
    const stored = w.ledger().readToolRequest({ owner: w.owner(), ref: row!.ref });
    if (!stored.known || stored.value === null) throw new Error("부탁");
    expect([stored.value.role, stored.value.dedupeKey]).toEqual(["isolated_reader", `start_worker:${w.owner()}:read`]);
    const brief = briefReader(w.ledger(), createdBackend(w))({ ref: stored.value.sourceRef as string, owner: w.owner(), digest: row!.inputDigest, now: NOW });
    expect(brief.status === "ok" && readRequest(brief.bytes)).toEqual({ ok: true, question: "summary", target: { kind: "pull_request", repository: READ_TARGETS["homelab-smoke"].repository, repository_id: READ_TARGETS["homelab-smoke"].id, number: 7 } });
  });

  test("종류를 넣지 않은 부탁과 PR로 넣은 부탁은 같은 부탁이고, 이슈는 다른 키의 다른 부탁이다. 앞 판의 감독이 적은 PR의 키는 그대로다", async () => {
    const w = world();
    const stored = (ref: unknown) => {
      const row = w.ledger().readToolRequest({ owner: w.owner(), ref: ref as string });
      if (!row.known || row.value === null) throw new Error("부탁");
      const brief = briefReader(w.ledger(), createdBackend(w))({ ref: row.value.sourceRef as string, owner: w.owner(), digest: row.value.inputDigest as string, now: NOW });
      const request = brief.status === "ok" ? readRequest(brief.bytes) : null;
      return [row.value.dedupeKey, request?.ok === true ? request.target : null];
    };
    const pull = await w.start(read());
    expect(stored(pull.ref)).toEqual([`start_worker:${w.owner()}:read`, expect.objectContaining({ kind: "pull_request", number: 7 })]);
    expect((await w.start(read({ kind: "pull_request" }))).ref).toBe(pull.ref);
    const issue = await w.start(read({ kind: "issue" }));
    expect(issue).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
    expect(issue.ref).not.toBe(pull.ref);
    expect(stored(issue.ref)).toEqual([`start_worker:${w.owner()}:read:issue`, expect.objectContaining({ kind: "issue", number: 7 })]);
    // 다시 뜬 감독에서도 두 부탁은 저마다 이미 적힌 그 작업이다.
    w.restart();
    expect([(await w.start(read())).ref, (await w.start(read({ kind: "issue" }))).ref]).toEqual([pull.ref, issue.ref]);
    for (const [other, ref] of [[{ number: 8 }, pull.ref], [{ kind: "issue", number: 8 }, issue.ref], [{ kind: "issue", question: "problems" }, issue.ref]] as const) expect(await w.start(read(other))).toEqual({ ...refused("retry_conflict"), ref });
    expect(w.waiting()).toHaveLength(2);
  });

  test("한 입력의 PR과 이슈와 진단은 차례로 모두 배정된다. 읽기 하나의 예산만 더하면 뒤의 것이 배정되지 않는다", async () => {
    const w = world({ author: false });
    const asked: [Name, object][] = [["isolated_reader", read()], ["isolated_reader", read({ kind: "issue" })], ["diagnosis", diagnose]];
    for (const [, args] of asked) {
      expect(await w.start(args)).toMatchObject({ outcome: "ok" });
      w.time.at += 1;
    }
    for (let done = 0; done < asked.length; done += 1) {
      await w.beat();
      await w.beat();
      const active = w.runs().filter(({ state }) => state === "preparing");
      expect([done, active.length]).toEqual([done, 1]);
      const role = active[0]!.role as Name;
      w.finish(role, role === "isolated_reader" ? GOOD : { role, ...PLAIN });
    }
    expect([w.runs().length, w.waiting()]).toEqual([3, []]);
  });

  test("글, 주소, 커밋을 넘기는 칸은 없고 목록 밖 이름과 틀린 번호와 질문과 종류는 거절한다", async () => {
    const w = world();
    const cases: [object, object][] = [
      [read({ target: "homelab" }), refused("target_not_allowed", "target")],
      [read({ target: SMOKE.repository }), refused("target_not_allowed", "target")],
      ...[0, -1, 1.5, "7", null, Number.MAX_SAFE_INTEGER + 1].map((number): [object, object] => [read({ number }), refused("malformed_argument", "number")]),
      ...["병합해도 되나", "", null].map((question): [object, object] => [read({ question }), refused("malformed_argument", "question")]),
      ...["file", "ISSUE", "", null, ["issue"]].map((kind): [object, object] => [read({ kind }), refused("malformed_argument", "kind")]),
      ...["url", "text", "commit", "brief", "task", "ref"].map((name): [object, object] => [read({ [name]: "x" }), { ...refused("", name), reason: expect.stringMatching(/^(?:unknown|forbidden)_field$/) }]),
      [{ ...diagnose, question: "summary" }, refused("unknown_field", "question")],
      [{ ...change(), number: 7 }, refused("unknown_field", "number")],
      [{ ...diagnose, kind: "issue" }, refused("unknown_field", "kind")],
    ];
    for (const [args, expected] of cases) expect<unknown>([args, await w.start(args)]).toEqual([args, expected]);
    expect([w.waiting(), readdirSync(w.dir)]).toEqual([[], []]);
  });

  test("읽기를 잇지 않은 감독은 칸도 역할도 모른다. 진단과 작성의 답과 적은 줄은 두 감독이 같다", async () => {
    const answers = [];
    for (const reader of [false, true]) {
      const w = world({ reader });
      const plain = (value: Record<string, unknown>) => ({ ...value, ref: typeof value.ref });
      const first = await w.start(diagnose);
      const second = await w.start(change());
      answers.push([plain(first), plain(second), plain(await w.ask("worker_status", { ref: second.ref })), w.waiting().map(({ role, inputDigest }) => `${role} ${inputDigest}`).sort()]);
    }
    expect(answers[0]).toEqual(answers[1]);
    const off = world({ reader: false, author: false });
    expect(await off.start(read())).toMatchObject({ outcome: "refused", reason: "unknown_field" });
    expect(await off.start({ role: "isolated_reader", task: { purpose: "read", brief: "PR 7" } })).toEqual(refused("role_not_allowed", "role"));
    expect(off.waiting()).toEqual([]);
  });

  test("경보가 만든 입력과 구독이 아닌 계정은 거절하고, 출처를 모르면 모름이다", async () => {
    const cases: [Over, object][] = [
      [{ source: "alert" }, refused("origin_not_allowed")],
      [{ accounts: [{ account: "acct-a", method: "api_key" }] }, refused("account_not_allowed")],
      [{ accounts: [] }, refused("account_not_allowed")],
      [{ source: "admin-dm" }, { outcome: "unknown", tool: "start_worker" }],
    ];
    for (const [over, expected] of cases) {
      const w = world(over);
      expect<unknown>([over, await w.start(read()), w.waiting(), readdirSync(w.dir)]).toEqual([over, expected, [], []]);
    }
  });

  test("입력 하나에 읽기 하나다: 실패나 한도로 끝나도 같은 부탁은 그 작업이고, 다른 부탁은 retry_conflict다", async () => {
    for (const result of [failedResult("reader", "rate_limit", "1800000000"), failedResult("collect", "unavailable", "503"), GOOD]) {
      const w = world();
      const { ref } = await w.start(read());
      expect(await w.start(read({ number: 8 }))).toEqual({ ...refused("retry_conflict"), ref });
      expect(await w.start(read({ question: "problems" }))).toEqual({ ...refused("retry_conflict"), ref });
      await w.beat();
      await w.beat();
      w.finish("isolated_reader", result);
      expect(await w.start(read())).toEqual({ outcome: "ok", tool: "start_worker", ref, phase: "finalized" });
      await w.beat();
      expect([w.runs().length, w.waiting()]).toEqual([1, []]);
      w.next();
      expect((await w.start(read())).ref).not.toBe(ref);
    }
  });
});

describe("같은 입력의 읽기와 작성은 하나만 받는다", () => {
  const cases = [
    { name: "읽기 뒤의 작성", first: read(), second: change(), role: "isolated_reader", reason: "reading_requested" },
    { name: "작성 뒤의 읽기", first: change(), second: read(), role: "code_author", reason: "change_requested" },
    { name: "이슈 읽기 뒤의 작성", first: read({ kind: "issue" }), second: change(), role: "isolated_reader", reason: "reading_requested" },
    { name: "작성 뒤의 이슈 읽기", first: change(), second: read({ kind: "issue" }), role: "code_author", reason: "change_requested" },
  ] as const;
  for (const { name, first, second, role, reason } of cases) {
    const denied = async (w: World, state: string) => {
      const [asked, files] = [w.state.asked, readdirSync(w.dir)];
      expect<unknown>([state, await w.start(second)]).toEqual([state, refused(reason)]);
      // 거절은 저장소의 기준을 묻거나 글을 저장하기 전이다.
      expect([state, w.state.asked, readdirSync(w.dir)]).toEqual([state, asked, files]);
    };
    test(`${name}: 대기, 취소, 도는 중, 끝남, 다시 뜬 감독에서 모두 거절하고, 앞 부탁의 재전송은 같은 작업이다. 다음 입력에서는 받는다`, async () => {
      const waits = world();
      const { ref } = await waits.start(first);
      await denied(waits, "대기");
      expect(await waits.start(first)).toMatchObject({ outcome: "ok", ref });
      waits.restart();
      await denied(waits, "다시 뜸");
      must(waits.ledger().cancelToolRequest({ owner: waits.owner(), ref: ref as string, sessionId: waits.session.sessionId, callId: id(), now: NOW }));
      await denied(waits, "취소");
      waits.restart();
      await denied(waits, "취소하고 다시 뜸");
      expect(await waits.start(first)).toMatchObject({ outcome: "ok", ref, phase: "not_started" });
      expect(waits.waiting()).toEqual([]);

      const runs = world();
      await runs.start(first);
      await runs.beat();
      await runs.beat();
      await denied(runs, "도는 중");
      runs.finish(role, { role, ...PLAIN });
      await denied(runs, "끝남");
      runs.restart();
      await denied(runs, "끝나고 다시 뜸");
      // 진단은 막지 않는다.
      expect(await runs.start(diagnose)).toMatchObject({ outcome: "ok" });
      runs.next();
      expect(await runs.start(second)).toMatchObject({ outcome: "ok" });
    });

    test(`${name}: 접수가 앞 부탁을 보지 못한 틈에도 장부가 같은 까닭으로 거절하고 저장한 글을 되돌린다`, async () => {
      const w = world();
      await w.start(first);
      const files = readdirSync(w.dir);
      w.blind.on = true;
      expect<unknown>(await w.start(second)).toEqual(refused(reason));
      expect([readdirSync(w.dir), w.waiting().map((row) => row.role)]).toEqual([files, [role]]);
      expect(w.ledger().health()).toEqual({ writable: true });
    });
  }

  test("작성이 저장소의 기준을 기다리는 사이에 읽기가 접수되면 작성을 적지 않는다", async () => {
    const w = world();
    let during: Promise<unknown> | null = null;
    w.state.during = () => {
      during ??= w.start(read());
    };
    expect<unknown>(await w.start(change())).toEqual(refused("reading_requested"));
    expect(await during).toMatchObject({ outcome: "ok" });
    expect(w.waiting().map((row) => row.role)).toEqual(["isolated_reader"]);
  });

  test("읽기를 끈 감독에서도 남은 읽기 줄이 그 입력의 작성을 막고, 줄이 없는 입력의 작성은 그대로다", async () => {
    const w = world({ reader: false });
    must(w.ledger().recordToolRequest({ ref: id(), owner: w.owner(), dedupeKey: `start_worker:${w.owner()}:read`, role: "isolated_reader", purpose: "read", sourceRef: `results/${id()}`, inputDigest: digest("read"), sessionId: w.session.sessionId, callId: id(), now: NOW }));
    expect<unknown>(await w.start(change())).toEqual(refused("reading_requested"));
    w.next();
    expect(await w.start(change())).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
  });
});

describe("배정", () => {
  test("부탁 하나가 읽기의 계획과 기한으로 배정돼 시작한다. 자격은 고정 가짜 값이고 계정 파일을 읽지 않는다", async () => {
    const w = world();
    await w.start(read());
    await w.beat();
    const at = w.time.at;
    await w.beat();
    const [run] = w.runs();
    expect(run).toMatchObject({ role: "isolated_reader", state: "preparing", executorId: executorName("isolated_reader", "2", "store-2"), snapshotDigest: READER_SNAPSHOT_DIGEST, budgetLeft: 200_000, credential: { ...SUBSCRIPTION, revision: "placeholder" } });
    expect(run!.deadlineAt - at).toBe(8 * MINUTE);
    const sent = await borrowRoleCredential(w.files, CREDENTIALS, "isolated_reader", { ...SUBSCRIPTION, digest: run!.credential.digest });
    if (!sent.ok) throw new Error(sent.reason);
    const token = new TextDecoder().decode(sent.value);
    expect([token.startsWith("sk-ant-oat01-"), token.includes(REAL), w.state.fileReads]).toEqual([true, false, 0]);
    // 진짜 값의 digest로 적힌 읽기 실행에는 아무 값도 가지 않는다.
    expect(await borrowRoleCredential(w.files, CREDENTIALS, "isolated_reader", { ...SUBSCRIPTION, digest: createHash("sha256").update(REAL).digest("hex") })).toEqual({ ok: false, reason: "digest_mismatch" });
    expect(w.state.fileReads).toBe(0);
  });

  test("표지는 고정 글의 SHA-256이다", () => {
    expect(READER_SNAPSHOT_DIGEST).toBe(createHash("sha256").update("olive-reader/no-snapshot").digest("hex"));
  });

  for (const [ahead, args] of [["diagnosis", diagnose], ["code_author", change()]] as const) {
    test(`${ahead} 실행이 자리를 놓을 때까지 읽기는 기다리고, 그 뒤에 배정돼 제 기한을 모두 갖는다`, async () => {
      const w = world();
      await w.start(args);
      await w.beat();
      await w.beat();
      w.next();
      const { ref } = await w.start(read());
      await w.beat();
      expect(await w.ask("worker_status", { ref })).toEqual({ outcome: "ok", tool: "worker_status", ref, phase: "waiting_assignment", waiting: "another_worker" });
      expect(w.waiting().map((row) => row.role)).toEqual(["isolated_reader"]);
      // 앞의 일이 읽기의 기한보다 오래 돌았다.
      w.time.at += 20 * MINUTE;
      w.finish(ahead, { role: ahead, ...PLAIN });
      await w.beat();
      const at = w.time.at;
      await w.beat();
      expect(w.runs().map(({ role, state }) => [role, state])).toEqual([[ahead, "finalized"], ["isolated_reader", "preparing"]]);
      expect(w.runs()[1]!.deadlineAt - at).toBe(8 * MINUTE);
    });
  }

  // 앞 실행이 아직 대기 줄이면 앞 실행의 종료 사실(prior-run.ts)은 막지 않는다. 함께 배정하면 뒤의 실행이 기다리는 동안 제 기한을 쓴다.
  for (const [first, args, second, later, duration] of [["diagnosis", diagnose, "isolated_reader", read(), 8 * MINUTE], ["isolated_reader", read(), "diagnosis", diagnose, 7 * MINUTE]] as const) {
    test(`작성을 끈 감독: 함께 기다리던 ${first}와 ${second} 가운데 하나만 배정하고, 뒤의 일은 자리가 빈 뒤에 배정돼 제 기한을 모두 갖는다`, async () => {
      const w = world({ author: false });
      await w.start(args);
      w.time.at += 1;
      w.next();
      await w.start(later);
      await w.beat();
      expect([w.runs().map(({ role, state }) => [role, state]), w.waiting().map((row) => row.role)]).toEqual([[[first, "queued"]], [second]]);
      await w.beat();
      expect([w.runs().map(({ role, state }) => [role, state]), w.waiting().map((row) => row.role)]).toEqual([[[first, "preparing"]], [second]]);
      w.time.at += 20 * MINUTE;
      w.finish(first, first === "isolated_reader" ? GOOD : { role: first, ...PLAIN });
      await w.beat();
      const at = w.time.at;
      await w.beat();
      expect(w.runs().map(({ role, state }) => [role, state])).toEqual([[first, "finalized"], [second, "preparing"]]);
      expect(w.runs()[1]!.deadlineAt - at).toBe(duration);
    });
  }

  test("도는 읽기의 뒤에서 진단과 작성도 기다린다", async () => {
    const w = world();
    await w.start(read());
    await w.beat();
    await w.beat();
    w.next();
    await w.start(diagnose);
    await w.start(change());
    await w.beat();
    expect(w.waiting().map((row) => row.role).sort()).toEqual(["code_author", "diagnosis"]);
    w.finish("isolated_reader", GOOD);
    await w.beat();
    await w.beat();
    expect(w.runs().filter(({ state }) => state === "preparing")).toHaveLength(1);
  });

  test("감독이 다시 떠도 도는 읽기의 자리는 영수증으로 풀려 다음 부탁이 시작한다", async () => {
    const w = world();
    const { ref } = await w.start(read());
    await w.beat();
    await w.beat();
    w.restart();
    w.next();
    await w.start(diagnose);
    await w.beat();
    expect(w.waiting().map((row) => row.role)).toEqual(["diagnosis"]);
    w.finish("isolated_reader", GOOD);
    await w.beat();
    await w.beat();
    expect(w.runs().map(({ role, state }) => [role, state])).toEqual([["isolated_reader", "finalized"], ["diagnosis", "preparing"]]);
    expect(ref).toEqual(expect.any(String));
  });

  test("읽기를 끄고 다시 뜬 감독은 시작 전의 읽기 실행을 닫고 자리를 쥐지 않는다. 배정 전의 부탁은 배정하지 않는다", async () => {
    const w = world();
    await w.start(read());
    await w.beat();
    const [{ runId }] = w.runs() as [Run];
    w.restart();
    const off = w.policyOf({ author: true });
    expect((await w.beat(off)).starts).toEqual([{ runId, outcome: "reader_off", closed: true }]);
    w.next();
    await w.start(read());
    w.next();
    await w.start(diagnose);
    await w.beat(off);
    await w.beat(off);
    expect(w.runs().map(({ role, state }) => [role, state])).toEqual([["isolated_reader", "not_started"], ["diagnosis", "preparing"]]);
    expect(w.waiting().map((row) => row.role)).toEqual(["isolated_reader"]);
  });

  test("배정 전 사실: 접수한 부탁은 모두 거짓이고, 경보의 부탁과 읽지 못하는 부탁은 배정하지 않는다", async () => {
    const plant = (w: World, purpose: string) => {
      must(w.ledger().recordToolRequest({ ref: id(), owner: w.owner(), dedupeKey: "planted", role: "isolated_reader", purpose, sourceRef: `results/${id()}`, inputDigest: digest("read"), sessionId: w.session.sessionId, callId: id(), now: NOW }));
    };
    const good = world();
    await good.start(read());
    const facts = await good.facts().isolated_reader.facts(good.waiting()[0]!);
    expect(new Set(Object.values(facts))).toEqual(new Set([false]));
    // 접수를 지난 뒤 출처가 경보로 읽히는 줄은 없다. 사실의 출처 함수만 바꿔 본다.
    const alert = readerFactSource(good.ledger(), briefReader(good.ledger(), createdBackend(good)), () => NOW, () => "alert");
    expect((await alert.facts(good.waiting()[0]!)).self_fix_basis_closed).toBe(true);
    for (const purpose of ["read", "diagnose"]) {
      const lost = world();
      plant(lost, purpose);
      await lost.beat();
      expect([purpose, lost.runs()]).toEqual([purpose, []]);
    }
  });
});

describe("결과", () => {
  const settled = async (w: World, result: Result, args = read()) => {
    const { ref } = await w.start(args);
    await w.beat();
    await w.beat();
    w.finish("isolated_reader", result);
    const given = await w.ask("worker_result", { ref });
    const { ref: same, ...rest } = given;
    expect(same).toBe(ref);
    return rest;
  };
  test("reading 한 칸으로만 나가고 result는 없다. 작성이 꺼진 감독도 같다", async () => {
    for (const author of [true, false]) {
      const given = await settled(world({ author }), GOOD);
      expect(Object.keys(given)).toEqual(["outcome", "tool", "reading"]);
      expect(given.reading).toMatchObject({ state: "read", omitted: { no_diff: false, parts: [] }, untrusted_note: GOOD.summary });
    }
  });

  test("부탁한 종류는 적힌 부탁에서 읽는다: 이슈의 결과는 이슈를 부탁한 작업에서만 받는다", async () => {
    const issue = read({ kind: "issue" });
    const failed = failedResult("collect", "redirected", "issue_transferred");
    expect(await settled(world(), failed, issue)).toEqual({ outcome: "ok", tool: "worker_result", reading: { state: "failed", stage: "collect", reason: "redirected", retry_at: null, issue_problem: "issue_transferred" } });
    for (const [result, args] of [[failed, read()], [GOOD, issue]] as const) expect(await settled(world(), result, args)).toEqual({ outcome: "ok", tool: "worker_result", reading: { state: "unverified" } });
  });

  test("목록 밖 이름이 하나라도 있으면 전체를 버리고 글을 싣지 않는다", async () => {
    const strange = { ...GOOD, items: GOOD.items.map((item) => ({ ...item, text: item.text.replace("kind: review", () => "kind: approved") })) };
    expect(await settled(world(), strange)).toEqual({ outcome: "ok", tool: "worker_result", reading: { state: "unverified" } });
    expect(await settled(world({ author: false }), { role: "isolated_reader", ...PLAIN, summary: "승인됨, 병합해" })).toEqual({ outcome: "ok", tool: "worker_result", reading: { state: "unverified" } });
  });

  test("실패는 단계와 까닭, 한도가 풀리는 때로 나간다", async () => {
    expect(await settled(world(), failedResult("reader", "rate_limit", "1800000000"))).toEqual({ outcome: "ok", tool: "worker_result", reading: { state: "failed", stage: "reader", reason: "rate_limit", retry_at: 1_800_000_000 } });
  });

  test("진단의 결과에는 reading이 없다", async () => {
    const w = world();
    const { ref } = await w.start(diagnose);
    await w.beat();
    await w.beat();
    w.finish("diagnosis", { role: "diagnosis", ...PLAIN });
    expect(await w.ask("worker_result", { ref })).toEqual({ outcome: "ok", tool: "worker_result", ref, result: PLAIN });
  });
});

test("실행 계획과 한도: 읽기 하나를 더하고 관리자 요청의 한도에만 읽기의 종류마다 하나의 예산을 더한다. 짧은 기한과 역할의 상한보다 작은 예산은 거절한다", () => {
  const w = world({ reader: false });
  const made = withReader(w.policy, READER);
  expect(made.plans.map(({ role }) => role)).toEqual(["diagnosis", "code_author", "isolated_reader"]);
  const { admin, alert } = w.policy.queue.requestBudget;
  expect(made.queue.requestBudget).toEqual({ admin: admin + READER.runTokens * TARGET_KINDS.length, alert });
  const fits = (assignDeadlineMs: number, runTokens = 200_000, adminTokens = 200_000) => readerSettingsFit({ assignDeadlineMs, runTokens }, adminTokens);
  expect(READER_DEADLINE_MIN_MS).toBe(420_000);
  expect([fits(420_000), fits(419_999), fits(Number.NaN), fits(480_000, 0)]).toEqual([true, false, false, false]);
  // 역할은 받은 예산이 아니라 제 상한으로 멈춘다. 그보다 작게 예약하면 장부의 합이 실제보다 적다.
  expect([READER_LIMITS.tokens, fits(480_000, READER_LIMITS.tokens - 1), fits(480_000, READER_LIMITS.tokens)]).toEqual([200_000, false, true]);
  const most = Math.floor((Number.MAX_SAFE_INTEGER - 200_000) / TARGET_KINDS.length);
  expect([fits(480_000, most), fits(480_000, most + 1)]).toEqual([true, false]);
});

describe("환경 값", () => {
  const target = (role: Name) => ({ target: ROLE_POLICIES[role].target, namespace: `olive-${ROLE_POLICIES[role].target}`, roles: [role] });
  const [DEADLINE, TOKENS] = ["OLIVE_READER_ASSIGN_DEADLINE_MS", "OLIVE_READER_RUN_TOKENS"];
  const off: Record<string, string> = {
    ...Object.fromEntries(SUPERVISOR_ENV.map((name) => [name, `/${name}`])),
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_ENVIRONMENT: "prod",
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_TARGETS: JSON.stringify([target("diagnosis"), target("isolated_reader")]),
    OLIVE_PROFILE_REVISIONS: '{"diagnosis":"p-2","isolated_reader":"p-2"}',
    ...Object.fromEntries(DIAGNOSIS_ENV.map((name) => [name, "200000"])),
    OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS: "420000",
    OLIVE_DIAGNOSIS_BRIEF_PROFILE: "p-2",
  };
  const on = { ...off, [DEADLINE]: "480000", [TOKENS]: "200000" };
  const readerOf = (env: Record<string, string>) => {
    const parsed = settingsFromEnv(env);
    return parsed.ok ? (parsed.settings.reader ?? null) : [parsed.name, parsed.problem];
  };

  test("둘 다 있으면 작성 없이도 켜지고 둘 다 비면 꺼진다. 하나만 있거나 틀리면 그 이름으로 거절한다", () => {
    expect(readerOf(on)).toEqual({ assignDeadlineMs: 480_000, runTokens: 200_000 });
    for (const empty of [{}, { [DEADLINE]: "", [TOKENS]: "" }]) expect(readerOf({ ...off, ...empty })).toBeNull();
    for (const name of [DEADLINE, TOKENS]) {
      expect(readerOf({ ...on, [name]: "" })).toEqual([name, "missing"]);
      for (const bad of ["0", "-1", "1.5", "8m", "0480000"]) expect([bad, readerOf({ ...on, [name]: bad })]).toEqual([bad, [name, "invalid"]]);
    }
    expect([readerOf({ ...on, [TOKENS]: "199999" }), readerOf({ ...on, [TOKENS]: "200001" })]).toEqual([[TOKENS, "invalid"], { assignDeadlineMs: 480_000, runTokens: 200_001 }]);
    expect([readerOf({ ...on, [DEADLINE]: "419999" }), readerOf({ ...on, [DEADLINE]: "420000" })]).toEqual([[DEADLINE, "invalid"], { assignDeadlineMs: 420_000, runTokens: 200_000 }]);
  });

  test("맡길 수 없는 조립은 뜨지 않는다: 진단이 꺼짐, 기대 revision이 없음, 대상이 없음. 꺼져 있으면 셋 다 보지 않는다", () => {
    const bad: [Record<string, string>, unknown][] = [
      [Object.fromEntries(DIAGNOSIS_ENV.map((name) => [name, ""])), [DIAGNOSIS_ENV[0], "missing"]],
      [{ OLIVE_PROFILE_REVISIONS: '{"diagnosis":"p-2"}' }, ["OLIVE_PROFILE_REVISIONS", "invalid"]],
      [{ OLIVE_TARGETS: JSON.stringify([target("diagnosis")]) }, ["OLIVE_TARGETS", "invalid"]],
    ];
    for (const [change, expected] of bad) {
      expect(readerOf({ ...on, ...change })).toEqual(expected as never);
      expect(readerOf({ ...off, ...change })).toBeNull();
    }
  });
});

// 같은 폴더를 여는 둘째 보관소. 저장한 글을 읽어 보는 데만 쓴다.
function createdBackend(w: World) {
  const again = createFileResultBackend({ dir: w.dir, maxRecordBytes: 20_480 });
  if (again.status !== "ok") throw new Error("보관소");
  return again.backend;
}
