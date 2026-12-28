// 작성 배정(src/supervisor/runtime/author-assign.ts)과 그 접수: 실제 임시 장부, 실제 질문 보관소, 실제 처리기와 잇기 조각으로 돈다. 가짜는 저장소의
// 기준을 읽는 함수와 계정 하나, 시계다. 끝에서 끝의 길은 test/e2e/author-roundtrip.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { readRequest, TARGET_NAMES, TARGETS } from "../../../src/author/request.ts";
import { ROLES } from "../../../src/contract/v1/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import type { AccountRef } from "../../../src/supervisor/accounts/fixed.ts";
import { SUPERVISOR_ENV, settingsFromEnv } from "../../../src/main/supervisor.ts";
import { PRE_ASSIGN_FACTS } from "../../../src/supervisor/dispatch/pick.ts";
import type { RepositoryBaseRead } from "../../../src/supervisor/frontdoor/repository-base.ts";
import { ROLE_POLICIES } from "../../../src/supervisor/roles/policy.ts";
import { AUTHOR_DEADLINE_MIN_MS, AUTHOR_PURPOSE, authorFactSource, authorPort, authorSettingsFit, SELF_REPOSITORIES, withAuthor, withAuthorPolicy } from "../../../src/supervisor/runtime/author-assign.ts";
import { DIAGNOSIS_ENV, diagnosisToolPolicy } from "../../../src/supervisor/runtime/diagnosis-assign.ts";
import { briefReader, createToolPorts, type ToolAdapterDeps } from "../../../src/supervisor/runtime/tools-adapter.ts";
import { createWorkerWiring, type ReadBase } from "../../../src/supervisor/runtime/worker-tool-wiring.ts";
import type { Origin } from "../../../src/supervisor/scheduler/queue.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { BRIEF_MAX_BYTES, storeBrief } from "../../../src/supervisor/scheduler/result-store.ts";
import { beginSession, id, must, NOW, open, ready, tempDir, tempPath, worker } from "../../ledger/helpers.ts";

const SMOKE = TARGETS["homelab-smoke"];
const PINNED = { kind: "pinned", repository: SMOKE.repository, repositoryId: SMOKE.id, commit: "c".repeat(40), tree: "d".repeat(40) } as const;
const SUBSCRIPTION: AccountRef = { account: "acct-a", method: "subscription" };
const originOf = (source: string): Origin | undefined => (source === "admin" || source === "alert" ? source : undefined);
const REQUEST = "README의 인사말을 고친다";
const change = (over: Record<string, unknown> = {}, brief = REQUEST) => ({ role: "code_author", target: "homelab-smoke", task: { purpose: AUTHOR_PURPOSE, brief }, ...over });
const diagnose = { role: "diagnosis", task: { purpose: "diagnose", brief: "왜 다시 떴나" } };
const refused = (reason: string, field: string | null = null) => ({ outcome: "refused", tool: "start_worker", reason, field });

function world(over: { source?: string; accounts?: AccountRef[]; author?: boolean; cardPaths?: boolean } = {}) {
  const ledger = ready(open(tempPath()));
  const backend = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 20_480 });
  if (backend.status !== "ok") throw new Error("보관소");
  const session = beginSession(ledger);
  // 입력 하나를 접수하고 지금 처리 중인 것으로 만든다.
  const next = (source = "admin") => {
    const requestId = id();
    must(ledger.enqueueInput({ requestId, source, sourceRef: { ref: `inbox/${id()}`, expiresAt: NOW + 3_600_000 }, receivedAt: NOW }));
    const inputs = ledger.listInputs();
    if (!inputs.known) throw new Error("입력");
    must(ledger.setProcessedSeq({ sessionId: session.sessionId, processedSeq: inputs.value.find((entry) => entry.requestId === requestId)!.seq }));
    return requestId;
  };
  const read = briefReader(ledger, backend.backend);
  const state = { at: 1_000, answer: PINNED as RepositoryBaseRead, asked: [] as string[], waits: [] as number[], during: () => {}, connected: true };
  const readBase: ReadBase = async (repository, { waitMs = Number.NaN } = {}) => {
    state.asked.push(repository);
    state.waits.push(waitMs);
    state.during();
    return state.answer;
  };
  const cards = { cardPaths: over.cardPaths ?? false };
  const wiring = createWorkerWiring({
    ledger,
    ports: createToolPorts({
      ledger,
      results: backend.backend,
      policy: over.author === false ? diagnosisToolPolicy : withAuthorPolicy(diagnosisToolPolicy),
      config: { purposeBriefMaxChars: 200 },
      random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
      cancel: { observe: () => {} } as unknown as ToolAdapterDeps["cancel"],
    }),
    now: () => NOW,
    monoNow: () => state.at,
    setTimer: () => () => {},
    programLimitMs: 300_000,
    ...(over.author === false ? {} : { author: { port: { ...authorPort(ledger, read, originOf, over.accounts ?? [SUBSCRIPTION]), get cardPaths() { return cards.cardPaths; } }, readBase } }),
  });
  let owner = next(over.source);
  const call = (tool: "start_worker" | "worker_status", args: unknown, from = owner, waitedMs = 0) =>
    wiring.handlers[tool]({ runId: session.runId, session: { id: session.sessionId, generation: session.runGeneration }, inputJobId: from, callId: id(), receivedAt: NOW }, args, waitedMs, () => state.connected);
  const waiting = () => {
    const rows = ledger.listWaitingToolRequests();
    if (!rows.known) throw new Error("대기");
    return rows.value;
  };
  const facts = authorFactSource(ledger, read, () => NOW, originOf);
  return { ledger, backend: backend.backend, read, cards, wiring, state, facts, call, waiting, first: owner, next: (source?: string) => (owner = next(source)), session };
}
const stored = (w: ReturnType<typeof world>) => {
  const [row] = w.waiting();
  const known = w.ledger.readToolRequest({ owner: row!.owner, ref: row!.ref });
  if (!known.known || known.value === null) throw new Error("부탁");
  const brief = w.read({ ref: known.value.sourceRef as string, owner: row!.owner, digest: row!.inputDigest, now: NOW });
  return brief.status === "ok" ? readRequest(brief.bytes) : brief.status;
};

describe("접수", () => {
  test("작성 부탁: 이름에서 정한 저장소의 지금 기준을 읽어 부탁의 글에 고정하고 한 줄로 적는다", async () => {
    const w = world();
    expect(await w.call("start_worker", change())).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment" });
    expect(w.state.asked).toEqual([SMOKE.repository]);
    expect(stored(w)).toEqual({ format: "olive-author-request/v1", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: PINNED.tree, request: REQUEST });
    expect(w.waiting().map(({ role, owner }) => [role, owner])).toEqual([["code_author", w.first]]);
    // 글은 장부에 없다.
    expect(JSON.stringify([w.waiting(), w.ledger.readToolRequest({ owner: w.first, ref: w.waiting()[0]!.ref })])).not.toContain("인사말");
  });

  test("target은 작성 부탁에만 있고 그때는 반드시 있으며, 목록의 이름만 받는다. 저장소, 커밋, 명령을 넘기는 칸은 없다", async () => {
    const w = world();
    const cases: [unknown, object][] = [
      [{ role: "code_author", task: { purpose: AUTHOR_PURPOSE, brief: REQUEST } }, refused("malformed_argument", "target")],
      [change({ target: 1 }), refused("malformed_argument", "target")],
      [change({ target: "olive" }), refused("target_not_allowed", "target")],
      [change({ target: SMOKE.repository }), refused("target_not_allowed", "target")],
      [{ ...diagnose, target: "homelab-smoke" }, refused("unknown_field", "target")],
      [change({ repository: SMOKE.repository }), refused("unknown_field", "repository")],
      [change({ commit: PINNED.commit }), refused("unknown_field", "commit")],
      [change({ branch: "main" }), refused("unknown_field", "branch")],
      [change({ command: "make" }), refused("forbidden_field", "command")],
      [change({ task: { purpose: "diagnose", brief: REQUEST } }), refused("purpose_not_allowed", "task.purpose")],
    ];
    for (const [args, expected] of cases) expect<unknown>([args, await w.call("start_worker", args)]).toEqual([args, expected]);
    expect([w.state.asked, w.waiting()]).toEqual([[], []]);
  });

  test("작성을 잇지 않은 감독은 target을 모르는 칸으로, 작성 역할을 허용하지 않는 역할로 거절한다. 진단의 답은 두 감독이 같다", async () => {
    const answers: unknown[][] = [];
    for (const author of [false, true]) {
      const w = world({ author });
      const answer = await w.call("start_worker", diagnose);
      const { ref, ...rest } = answer as { ref: string };
      const row = w.ledger.readToolRequest({ owner: w.first, ref });
      if (!row.known || row.value === null) throw new Error("부탁");
      answers.push([Object.keys(answer as object), rest, row.value.dedupeKey === `start_worker:${w.first}:diagnose`, Object.keys((await w.call("worker_status", { ref })) as object)]);
      expect(w.state.asked).toEqual([]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]!.slice(1, 3)).toEqual([{ outcome: "ok", tool: "start_worker", phase: "waiting_assignment", usualMinutes: 5 }, true]);
    const off = world({ author: false });
    expect(await off.call("start_worker", change())).toEqual(refused("unknown_field", "target"));
    expect(await off.call("start_worker", { role: "code_author", task: { purpose: AUTHOR_PURPOSE, brief: REQUEST } })).toEqual(refused("role_not_allowed", "role"));
  });

  test("경보가 만든 입력, 구독이 아닌 계정은 기준을 묻기 전에 거절하고, 출처를 모르면 모름이다", async () => {
    const cases: [Parameters<typeof world>[0], object][] = [
      [{ source: "alert" }, refused("origin_not_allowed")],
      [{ accounts: [{ account: "acct-a", method: "api_key" }] }, refused("account_not_allowed")],
      [{ accounts: [] }, refused("account_not_allowed")],
      [{ source: "admin-dm" }, { outcome: "unknown", tool: "start_worker" }],
    ];
    for (const [over, expected] of cases) {
      const w = world(over);
      expect<unknown>([over, await w.call("start_worker", change())]).toEqual([over, expected]);
      expect([w.state.asked, w.waiting()]).toEqual([[], []]);
    }
  });

  test("기준을 읽지 못한 것과 답을 모르는 것을 가르고, 다른 저장소의 기준은 쓰지 않는다. 어느 쪽도 적지 않고 다시 부탁할 수 있다", async () => {
    const w = world();
    const cases: [RepositoryBaseRead, object][] = [
      [{ kind: "unavailable", reason: "read_failed" }, refused("base_unavailable")],
      [{ kind: "unknown", cause: "timeout" }, { outcome: "unknown", tool: "start_worker" }],
      [{ ...PINNED, repository: "ukyi-app/olive" }, refused("base_unavailable")],
      [{ ...PINNED, repositoryId: SMOKE.id + 1 }, refused("base_unavailable")],
      [{ ...PINNED, commit: "main" }, { outcome: "unknown", tool: "start_worker" }],
    ];
    for (const [answer, expected] of cases) {
      w.state.answer = answer;
      expect<unknown>([answer, await w.call("start_worker", change())]).toEqual([answer, expected]);
      expect(w.waiting()).toEqual([]);
    }
    w.state.during = () => { throw new Error("현관"); };
    expect(await w.call("start_worker", change())).toEqual({ outcome: "unknown", tool: "start_worker" });
    w.state.during = () => {};
    w.state.answer = PINNED;
    expect(await w.call("start_worker", change())).toMatchObject({ outcome: "ok" });
  });

  test("기준은 도구의 답을 쥘 수 있는 시간 안에서만 기다리고, 감독의 끝 차례는 그 기다림을 바로 끝낸다", async () => {
    const w = world();
    await w.call("start_worker", change(), undefined, 20_000);
    // 영수증을 기다린 시간은 단조 시계의 차라 소수다. 현관 링크는 정수의 기다림만 받으므로 내려서 넘기고, 1ms가 안 남으면 묻지 않는다.
    const late = world();
    await late.call("start_worker", change(), undefined, 26_000.25);
    expect([w.state.waits, late.state.waits]).toEqual([[30_000], [23_999]]);
    for (const waited of [49_999.5, 50_000]) {
      const spent = world();
      expect([waited, await spent.call("start_worker", change(), undefined, waited)]).toEqual([waited, { outcome: "unknown", tool: "start_worker" }]);
      expect(spent.state.asked).toEqual([]);
    }
    const stopping = world();
    stopping.state.answer = new Promise(() => {}) as never;
    const call = stopping.call("start_worker", change());
    await Bun.sleep(0);
    stopping.wiring.stop();
    expect(await call).toEqual({ outcome: "unknown", tool: "start_worker" });
    expect(stopping.waiting()).toEqual([]);
  });

  test("기준을 읽는 동안 그 호출의 연결이 끊기거나 기준의 답과 함께 감독의 끝 차례가 오면 적지 않는다. 다시 이은 뒤의 같은 부탁은 받는다", async () => {
    const cut = world();
    cut.state.during = () => void (cut.state.connected = false);
    expect(await cut.call("start_worker", change())).toEqual({ outcome: "unknown", tool: "start_worker" });
    expect([cut.state.asked.length, cut.waiting()]).toEqual([1, []]);
    cut.state.during = () => {};
    cut.state.connected = true;
    expect(await cut.call("start_worker", change())).toMatchObject({ outcome: "ok" });
    const ending = world();
    ending.state.during = () => ending.wiring.stop();
    expect(await ending.call("start_worker", change())).toEqual({ outcome: "unknown", tool: "start_worker" });
    expect([ending.state.asked.length, ending.waiting()]).toEqual([1, []]);
  });

  test("이번 입력에만 묶인다: 지난 입력의 ID로는 시작하지 못하고, 기준을 읽는 동안 다음 입력으로 넘어가도 적지 않는다", async () => {
    const w = world();
    const second = w.next();
    expect(await w.call("start_worker", change(), w.first)).toEqual(refused("not_own_input"));
    expect(w.state.asked).toEqual([]);
    w.state.during = () => void w.next();
    expect(await w.call("start_worker", change(), second)).toEqual(refused("not_own_input"));
    expect(w.waiting()).toEqual([]);
  });

  test("입력 하나에 작성 작업은 하나다: 같은 부탁은 저장소의 기준이 바뀌어도 같은 작업이고, 다른 부탁은 retry_conflict다", async () => {
    const w = world();
    const { ref } = (await w.call("start_worker", change())) as { ref: string };
    w.state.answer = { ...PINNED, commit: "e".repeat(40), tree: "f".repeat(40) };
    expect(await w.call("start_worker", change())).toMatchObject({ outcome: "ok", ref });
    expect(await w.call("start_worker", change({}, "다른 것을 고친다"))).toEqual({ ...refused("retry_conflict"), ref });
    expect([w.state.asked.length, w.waiting().length, stored(w)]).toEqual([1, 1, expect.objectContaining({ base_commit: PINNED.commit })]);
    // 다음 입력의 같은 부탁은 새 작업이고 그때의 기준을 쓴다.
    w.next();
    const later = (await w.call("start_worker", change())) as { ref: string };
    expect([later.ref === ref, w.waiting().length, w.state.asked.length]).toEqual([false, 2, 2]);
  });

  test("카드 스위치를 켠 감독만 부탁에 card_paths를 싣는다. 이미 적힌 부탁을 다시 부르면 그사이 스위치가 바뀌었어도 처음의 글 그대로다", async () => {
    for (const isOn of [true, false]) {
      const w = world({ cardPaths: isOn });
      const { ref } = (await w.call("start_worker", change())) as { ref: string };
      const first = stored(w);
      expect(first).toEqual({ format: "olive-author-request/v1", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: PINNED.tree, request: REQUEST, ...(isOn ? { card_paths: "on" } : {}) });
      w.cards.cardPaths = !isOn;
      expect(await w.call("start_worker", change())).toMatchObject({ outcome: "ok", ref });
      expect([w.waiting().length, stored(w)]).toEqual([1, first]);
    }
  });

  test("부탁의 글 전체가 상한의 바이트까지면 받고 한 바이트라도 넘으면 접수에서 거절한다", async () => {
    const empty = JSON.stringify({ format: "olive-author-request/v1", repository: SMOKE.repository, base_commit: PINNED.commit, base_tree: PINNED.tree, request: "" }).length;
    const w = world();
    expect(BRIEF_MAX_BYTES).toBe(16_384);
    for (const brief of ["a".repeat(16_384 - empty + 1), "가".repeat(5_461), "a".repeat(16_385)]) expect(await w.call("start_worker", change({}, brief))).toEqual(refused("malformed_argument", "task.brief"));
    expect(w.waiting()).toEqual([]);
    expect(await w.call("start_worker", change({}, "a".repeat(16_384 - empty)))).toMatchObject({ outcome: "ok" });
  });

  test("다른 작업자가 자리를 쓰고 있으면 받아 두고 기다리는 까닭을 싣는다. 자리가 비면 까닭도 없다", async () => {
    const w = world();
    const other = must(w.ledger.admitRun(worker())).run.runId;
    must(w.ledger.startRun({ runId: other, requestId: id(), stopGeneration: 0, now: NOW }));
    const started = (await w.call("start_worker", change())) as { ref: string };
    expect(started).toEqual({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment", waiting: "another_worker" } as never);
    expect(await w.call("worker_status", { ref: started.ref })).toMatchObject({ phase: "waiting_assignment", waiting: "another_worker" });
    const free = world();
    const { ref } = (await free.call("start_worker", change())) as { ref: string };
    expect(await free.call("worker_status", { ref })).toEqual({ outcome: "ok", tool: "worker_status", ref, phase: "waiting_assignment" });
  });
});

describe("배정 전 사실", () => {
  const CLEAR = Object.fromEntries(PRE_ASSIGN_FACTS.map((name) => [name, false]));
  const only = { prior_run_end_unconfirmed: false };
  // 접수를 거치지 않고 저장소와 글을 고른 부탁. 지금의 목록에 없는 저장소의 막이를 본다.
  const planted = (repository: string, over: { source?: string; purpose?: string; body?: string } = {}) => {
    const w = world({ source: over.source });
    const owner = w.first;
    const retryKey = `start_worker:${owner}:change`;
    const body = new TextEncoder().encode(over.body ?? JSON.stringify({ format: "olive-author-request/v1", repository, base_commit: PINNED.commit, base_tree: PINNED.tree, request: REQUEST }));
    const kept = storeBrief(w.backend, { owner, retryKey, body, now: NOW, expiresAt: NOW + 3_600_000 });
    if (kept.status !== "stored") throw new Error(kept.status);
    must(w.ledger.recordToolRequest({ ref: id(), owner, dedupeKey: retryKey, role: "code_author", purpose: over.purpose ?? AUTHOR_PURPOSE, sourceRef: kept.ref, inputDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"), sessionId: w.session.sessionId, callId: id(), now: NOW }));
    return { ...w, item: w.waiting()[0]! };
  };

  test("접수한 작성 부탁은 여섯이 모두 false이고, 앞 실행의 끝을 모르면 그 사실만 true다", async () => {
    const w = world();
    await w.call("start_worker", change());
    const [item] = w.waiting();
    expect(await w.facts.facts(item!)).toEqual(CLEAR);
    must(w.ledger.startRun({ runId: must(w.ledger.admitRun(worker())).run.runId, requestId: id(), stopGeneration: 0, now: NOW }));
    expect(await w.facts.facts(item!)).toEqual({ ...CLEAR, prior_run_end_unconfirmed: true });
  });

  test("막는 저장소 넷은 글자의 대소문자가 달라도 self_repo_write가 true이고 고칠 수 있는 목록에 없다", async () => {
    expect([...SELF_REPOSITORIES].sort()).toEqual(["ukyi-app/homelab-app-template", "ukyi-app/homelab-bot", "ukyi-app/homelab-bot-ops", "ukyi-app/olive"]);
    expect(TARGET_NAMES.filter((name) => SELF_REPOSITORIES.includes(TARGETS[name].repository.toLowerCase()))).toEqual([]);
    for (const repository of [...SELF_REPOSITORIES, "Ukyi-App/Olive"]) {
      const { facts, item } = planted(repository);
      expect([repository, await facts.facts(item)]).toEqual([repository, { ...only, role_purpose_not_allowed: false, source_not_pinned: false, self_repo_write: true, self_fix_basis_closed: false }]);
    }
  });

  test("출처가 경보면 self_fix_basis_closed가 true이고, 모르는 출처나 목록 밖 저장소의 칸은 비운다", async () => {
    const alert = planted(SMOKE.repository, { source: "alert" });
    expect(await alert.facts.facts(alert.item)).toEqual({ ...CLEAR, self_fix_basis_closed: true });
    const strange = planted(SMOKE.repository, { source: "admin-dm" });
    expect(Object.hasOwn(await strange.facts.facts(strange.item), "self_fix_basis_closed")).toBe(false);
    const outside = planted("ukyi-app/other");
    expect(Object.hasOwn(await outside.facts.facts(outside.item), "external_code")).toBe(false);
  });

  test("부탁의 꼴, 목적, 저장한 글의 digest 가운데 하나라도 어긋나거나 장부를 읽지 못하면 비운다", async () => {
    for (const over of [{ body: "고쳐 줘" }, { purpose: "diagnose" }]) {
      const w = planted(SMOKE.repository, over);
      expect<unknown>([over, await w.facts.facts(w.item)]).toEqual([over, only]);
    }
    const w = planted(SMOKE.repository);
    expect(await w.facts.facts({ ...w.item, inputDigest: "0".repeat(64) })).toEqual(only);
    const broken: Pick<Ledger, "listRuns" | "slotHolds" | "readToolRequest" | "listInputs"> = { listRuns: () => ({ known: false }) as never, slotHolds: () => w.ledger.slotHolds(), readToolRequest: (query) => w.ledger.readToolRequest(query), listInputs: () => w.ledger.listInputs() };
    expect(await authorFactSource(broken, w.read, () => NOW, originOf).facts(w.item)).toEqual({});
  });
});

test("실행 계획과 한도: 진단의 계획 뒤에 작성 하나를 더하고, 관리자 요청의 한도에만 작성 하나의 예산을 더한다. 짧은 기한과 0 이하의 예산은 거절한다", () => {
  const base = { plans: [{ role: "diagnosis" }], queue: { alertMaxWaitMs: 1, requestBudget: { admin: 200_000, alert: 100_000 } } };
  const made = withAuthor(base as never, { assignDeadlineMs: 45 * 60_000, runTokens: 1_000_000 });
  expect(made.plans.map(({ role }) => role)).toEqual(["diagnosis", "code_author"]);
  expect(made.plans[1]).toMatchObject({ budgetLeft: 1_000_000, runDurationMs: 2_700_000 });
  expect(made.queue).toEqual({ alertMaxWaitMs: 1, requestBudget: { admin: 1_200_000, alert: 100_000 } });
  const fits = (assignDeadlineMs: number, runTokens = 1, adminTokens = 200_000) => authorSettingsFit({ assignDeadlineMs, runTokens }, adminTokens);
  expect([fits(AUTHOR_DEADLINE_MIN_MS), fits(AUTHOR_DEADLINE_MIN_MS + 1), fits(Number.NaN), fits(AUTHOR_DEADLINE_MIN_MS + 1, 0)]).toEqual([false, true, false, false]);
  // 더한 한도가 안전한 정수인 데까지만 받는다.
  const most = Number.MAX_SAFE_INTEGER - 200_000;
  expect([fits(2_700_000, most), fits(2_700_000, most + 1)]).toEqual([true, false]);
});

describe("환경 값", () => {
  const target = (role: "diagnosis" | "code_author" | "pr_review") => ({ target: ROLE_POLICIES[role].target, namespace: `olive-${ROLE_POLICIES[role].target}`, roles: [role] });
  const diagnosis: Record<string, string> = {
    ...Object.fromEntries(SUPERVISOR_ENV.map((name) => [name, `/${name}`])),
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_ENVIRONMENT: "prod",
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_TARGETS: JSON.stringify([target("diagnosis"), target("code_author")]),
    OLIVE_PROFILE_REVISIONS: '{"diagnosis":"p-2","code_author":"p-2"}',
    ...Object.fromEntries(DIAGNOSIS_ENV.map((name) => [name, "200000"])),
    OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS: "420000",
    OLIVE_DIAGNOSIS_BRIEF_PROFILE: "p-2",
  };
  const [DEADLINE, TOKENS] = ["OLIVE_AUTHOR_ASSIGN_DEADLINE_MS", "OLIVE_AUTHOR_RUN_TOKENS"];
  const on = { ...diagnosis, [DEADLINE]: "2700000", [TOKENS]: "1000000" };
  const authorOf = (env: Record<string, string>) => {
    const parsed = settingsFromEnv(env);
    return parsed.ok ? (parsed.settings.author ?? null) : [parsed.name, parsed.problem];
  };

  test("둘 다 있으면 켜지고 둘 다 비면 꺼진다. 하나만 있거나 꼴이 틀리거나 기한이 40분을 넘지 않으면 그 이름으로 거절한다", () => {
    expect(authorOf(on)).toEqual({ assignDeadlineMs: 2_700_000, runTokens: 1_000_000 });
    for (const off of [{}, { [DEADLINE]: "", [TOKENS]: "" }]) expect(authorOf({ ...diagnosis, ...off })).toBeNull();
    for (const name of [DEADLINE, TOKENS]) {
      expect(authorOf({ ...on, [name]: "" })).toEqual([name, "missing"]);
      for (const bad of ["0", "-1", "1.5", "1e7", "02700000", " 2700000", "45m", "9999999999"]) expect([bad, authorOf({ ...on, [name]: bad })]).toEqual([bad, [name, "invalid"]]);
    }
    expect([authorOf({ ...on, [DEADLINE]: "2400000" }), authorOf({ ...on, [DEADLINE]: "2400001" })]).toEqual([[DEADLINE, "invalid"], { assignDeadlineMs: 2_400_001, runTokens: 1_000_000 }]);
  });

  test("맡길 수 없는 조립은 뜨지 않는다: 진단이 꺼짐, 작성의 기대 revision이 없음, 작성의 대상이 없음", () => {
    expect(authorOf({ ...on, ...Object.fromEntries(DIAGNOSIS_ENV.map((name) => [name, ""])) })).toEqual([DIAGNOSIS_ENV[0], "missing"]);
    expect(authorOf({ ...on, OLIVE_PROFILE_REVISIONS: '{"diagnosis":"p-2"}' })).toEqual(["OLIVE_PROFILE_REVISIONS", "invalid"]);
    for (const row of [[], [{ ...target("code_author"), roles: [] }], [{ ...target("code_author"), target: "other" }]]) expect(authorOf({ ...on, OLIVE_TARGETS: JSON.stringify([target("diagnosis"), ...row]) })).toEqual(["OLIVE_TARGETS", "invalid"]);
    // 작성이 꺼져 있으면 셋 다 보지 않는다.
    expect(authorOf({ ...diagnosis, OLIVE_PROFILE_REVISIONS: '{"diagnosis":"p-2"}', OLIVE_TARGETS: JSON.stringify([target("diagnosis")]) })).toBeNull();
  });

  test("자체 리뷰는 작성 위에서만 켜지고, 리뷰의 기대 revision이나 대상이 없으면 뜨지 않는다", () => {
    const both = { ...on, OLIVE_REVIEW_ASSIGN_DEADLINE_MS: "1500000", OLIVE_REVIEW_RUN_TOKENS: "300000", OLIVE_PROFILE_REVISIONS: '{"diagnosis":"p-2","code_author":"p-2","pr_review":"p-2"}', OLIVE_TARGETS: JSON.stringify([target("diagnosis"), target("code_author"), target("pr_review")]) };
    const reviewOf = (over: Record<string, string> = {}) => {
      const parsed = settingsFromEnv({ ...both, ...over });
      return parsed.ok ? (parsed.settings.review ?? null) : [parsed.name, parsed.problem];
    };
    expect(reviewOf()).toEqual({ assignDeadlineMs: 1_500_000, runTokens: 300_000 });
    expect(reviewOf({ OLIVE_REVIEW_ASSIGN_DEADLINE_MS: "", OLIVE_REVIEW_RUN_TOKENS: "" })).toBeNull();
    expect(reviewOf({ OLIVE_REVIEW_RUN_TOKENS: "99999" })).toEqual(["OLIVE_REVIEW_RUN_TOKENS", "invalid"]);
    expect(reviewOf({ [DEADLINE]: "", [TOKENS]: "" })).toEqual([DEADLINE, "missing"]);
    expect(reviewOf({ OLIVE_PROFILE_REVISIONS: diagnosis.OLIVE_PROFILE_REVISIONS! })).toEqual(["OLIVE_PROFILE_REVISIONS", "invalid"]);
    expect(reviewOf({ OLIVE_TARGETS: diagnosis.OLIVE_TARGETS! })).toEqual(["OLIVE_TARGETS", "invalid"]);
  });
});

test("허용 표: 작성을 더해도 다른 역할의 답은 진단의 표 그대로다", () => {
  const policy = withAuthorPolicy(diagnosisToolPolicy);
  for (const role of ROLES) for (const purpose of ["diagnose", "change", "x"]) {
    expect([role, purpose, policy.judge(role, purpose)]).toEqual([role, purpose, role === "code_author" ? (purpose === "change" ? "allowed" : "purpose_not_allowed") : diagnosisToolPolicy.judge(role, purpose)]);
  }
});
