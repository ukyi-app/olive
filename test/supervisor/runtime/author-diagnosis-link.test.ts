// 작성 부탁이 가리킨 진단(start_worker의 diagnosis_ref): 접수에서 확정된 게시와 병합이 그 진단의 장애 색인 줄을 채우는 데까지. 실제 임시 장부, 실제 질문
// 보관소, 실제 처리기와 잇기 조각으로 돈다. 가짜는 저장소의 기준과 계정 하나, 시계이고, 실행의 진행은 장부의 쓰기로 옮긴다.
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { readRequest, TARGETS } from "../../../src/author/request.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { authorPort, withAuthorPolicy } from "../../../src/supervisor/runtime/author-assign.ts";
import { diagnosisToolPolicy } from "../../../src/supervisor/runtime/diagnosis-assign.ts";
import { readerPort } from "../../../src/supervisor/runtime/reader-assign.ts";
import { briefReader, createToolPorts, type ToolAdapterDeps } from "../../../src/supervisor/runtime/tools-adapter.ts";
import { createWorkerWiring } from "../../../src/supervisor/runtime/worker-tool-wiring.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import type { AttachedWorkers } from "../../../src/supervisor/scheduler/tools.ts";
import { beginSession, digest, from, id, must, NOW, open, ready, sendOutput, tempDir, tempPath, worker } from "../../ledger/helpers.ts";

const SMOKE = TARGETS["homelab-smoke"];
const HOUR = 3_600_000;
const FRONT = "front-door";
const PR = 17;
const ACCOUNTS = [{ account: "acct-a", method: "subscription" }] as const;
const originOf = (source: string) => (source === "admin" || source === "alert" ? source : undefined);
const REQUEST = "README의 인사말을 고친다";
const change = (over: Record<string, unknown> = {}, brief = REQUEST) => ({ role: "code_author", target: "homelab-smoke", ...over, task: { purpose: "change", brief } });
const READ = { role: "isolated_reader", target: "homelab-smoke", number: 1, question: "summary" };
const DIAGNOSE = { role: "diagnosis", task: { purpose: "diagnose", brief: "왜 다시 떴나" } };
type Role = "diagnosis" | "code_author";
type End = "completed" | "failed";

function world() {
  const ledger = ready(open(tempPath()));
  const dir = tempDir();
  const made = createFileResultBackend({ dir, maxRecordBytes: 20_480 });
  if (made.status !== "ok") throw new Error("보관소");
  const { backend } = made;
  const read = briefReader(ledger, backend);
  let session = beginSession(ledger);
  const state = { now: NOW, readers: "matched" as AttachedWorkers };
  const policy = { originOf, accounts: ACCOUNTS };
  const wire = (writes: boolean) => createWorkerWiring({
    ledger,
    ports: {
      ...createToolPorts({
        ledger,
        results: backend,
        policy: writes ? withAuthorPolicy(diagnosisToolPolicy) : diagnosisToolPolicy,
        config: { purposeBriefMaxChars: 200 },
        random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
        cancel: { observe: () => {} } as unknown as ToolAdapterDeps["cancel"],
      }),
      reader: readerPort(ledger, policy as never),
      workers: { attached: (role) => ({ known: true, value: role === "isolated_reader" ? state.readers : "matched" }) },
    },
    now: () => state.now,
    monoNow: () => 0,
    setTimer: () => () => {},
    programLimitMs: 300_000,
    ...(writes
      ? {
          author: {
            port: authorPort(ledger, read, originOf, ACCOUNTS),
            readBase: async () => ({ kind: "pinned", repository: SMOKE.repository, repositoryId: SMOKE.id, commit: "c".repeat(40), tree: "d".repeat(40) }) as const,
          },
        }
      : {}),
  });
  let wiring = wire(true);
  // 입력 하나를 접수하고 지금 처리 중인 것으로 만든다. 현관의 계약에 없는 출처는 접수 함수로 적는다.
  const input = (source: string = "admin", expiresAt = NOW + HOUR) => {
    const [owner, ref] = [id(), `inbox/${id()}`];
    if (originOf(source) === undefined) must(ledger.enqueueInput({ requestId: owner, source, sourceRef: { ref, expiresAt }, receivedAt: NOW }));
    else must(ledger.applyFrontDoorInput({ sender: FRONT, jobId: owner, requestDigest: digest(owner), stopGeneration: 0, source: source as "admin", sourceRef: { ref, digest: digest(ref), expiresAt }, now: NOW }));
    const inputs = ledger.listInputs();
    if (!inputs.known) throw new Error("입력");
    must(ledger.setProcessedSeq({ sessionId: session.sessionId, processedSeq: inputs.value.find((entry) => entry.requestId === owner)!.seq }));
    return { owner, ref };
  };
  const start = async (owner: string, args: unknown) => {
    const live = ledger.liveSession();
    if (!live.known || live.value === null) throw new Error("세션");
    const { runId, sessionId, generation } = live.value;
    return (await wiring.handlers.start_worker({ runId, session: { id: sessionId, generation }, inputJobId: owner, callId: id(), receivedAt: NOW }, args, 0, () => true)) as { outcome: string; ref: string };
  };
  const request = (owner: string, ref: string) => {
    const row = ledger.readToolRequest({ owner, ref });
    if (!row.known || row.value === null) throw new Error("부탁");
    return row.value;
  };
  return {
    ledger,
    state,
    input,
    start,
    request,
    // 말 하나가 진단을 맡긴다.
    diagnose: async (source?: string, expiresAt?: number) => {
      const asked = input(source, expiresAt);
      return { ...asked, ref: (await start(asked.owner, DIAGNOSE)).ref, sourceRef: asked.ref };
    },
    body: (owner: string, ref: string) => {
      const { sourceRef, inputDigest } = request(owner, ref);
      const brief = read({ ref: sourceRef, owner, digest: inputDigest, now: state.now });
      return brief.status === "ok" ? readRequest(brief.bytes) : brief.status;
    },
    files: () => readdirSync(dir),
    // 같은 장부와 보관소로, 작성을 끄고 읽기만 켠 감독이 뜬다.
    withoutAuthor: () => void (wiring = wire(false)),
    rotate: () => void (session = beginSession(ledger, { previous: session })),
  };
}
type World = ReturnType<typeof world>;

// 부탁을 배정해 시작한다. 돌려준 함수가 끝까지 옮긴다. failed면 결과 없이 끝난다.
function assigned({ ledger }: World, ref: string, role: Role) {
  const executorId = `executor/${role}/0/store-a`;
  const { snapshotDigest, profileRevision, policyRevision, credential, deadlineAt } = worker();
  const { run } = must(ledger.assignToolRequest({ ref, runId: id(), snapshotDigest: snapshotDigest as string, profileRevision, policyRevision, executorId, credential, deadlineAt, budgetLeft: 100, now: NOW }));
  const { runId } = run;
  const sender = from(run);
  const requestId = id();
  must(ledger.startRun({ runId, requestId, stopGeneration: 0, now: NOW }));
  const receipt = (action: string, more: object) => must(ledger.applyReceipt({ action, receiptId: id(), runId, bodyDigest: digest(action), now: NOW, ...more } as Parameters<Ledger["applyReceipt"]>[0], sender));
  receipt("receipt_accepted", { instructionRequestId: requestId, instruction: "task_start" });
  receipt("receipt_started", { instructionRequestId: requestId });
  return {
    runId,
    end(exit: End = "completed") {
      receipt("receipt_stopped", { exit });
      if (exit === "completed") {
        const reportId = id();
        must(ledger.recordReport({ reportId, action: "report_result", runId, bodyDigest: digest("report"), storedRef: `results/${runId}`, resultDigest: digest("result"), signal: null, now: NOW }, sender));
        must(ledger.markResult({ runId, resultDigest: digest("result"), reportId, now: NOW }));
      }
      const finalize = id();
      must(ledger.recordFinalizeInstruction({ runId, requestId: finalize, stopGeneration: 0, now: NOW }));
      receipt("receipt_cleaned", { instructionRequestId: finalize });
      return runId;
    },
  };
}
const finish = (w: World, ref: string, role: Role, exit?: End) => assigned(w, ref, role).end(exit);
// 작성의 변경이 초안 PR이 되고 병합된다.
function shipped({ ledger }: World, runId: string, prNumber = PR) {
  const { jobId } = sendOutput(ledger, "publication_candidate", { runId }).job;
  must(ledger.settleFrontDoorPublication({ recipient: FRONT, jobId, outcome: "posted", prNumber, now: NOW }));
  must(ledger.applyFrontDoorMerge({ sender: FRONT, jobId: id(), requestDigest: digest(id()), publicationJobId: jobId, mergeCommit: "a".repeat(40), mergedAt: NOW, now: NOW }));
}
const indexed = ({ ledger }: World, runId: string) => {
  const row = ledger.diagnosisIncident({ runId });
  if (!row.known) throw new Error(row.reason);
  return row.value === null ? null : [row.value.prNumber, row.value.outcome];
};
const forget = ({ ledger }: World, sourceRef: string) => must(ledger.applyFrontDoorForget({ sender: FRONT, jobId: id(), requestDigest: digest(id()), sourceRef, now: NOW }));
const accepted = (link?: "linked" | "not_linked") => ({ outcome: "ok", tool: "start_worker", ref: expect.any(String), phase: "waiting_assignment", ...(link === undefined ? {} : { diagnosis_link: link }) });

for (const source of ["alert", "admin"]) {
  test(`앞 말(${source})의 진단을 보고 다음 말에서 고치면 그 진단의 색인 줄에 PR 번호와 병합이 적힌다`, async () => {
    const w = world();
    const other = await w.diagnose();
    const basis = await w.diagnose(source);
    const runs = [finish(w, other.ref, "diagnosis"), finish(w, basis.ref, "diagnosis")];
    const { owner } = w.input();
    const asked = await w.start(owner, change({ diagnosis_ref: basis.ref }));
    expect(asked).toEqual(accepted("linked"));
    // 참조는 장부의 키에만 있다. 작성 작업자가 받는 글은 칸이 없는 부탁과 같다.
    expect(w.request(owner, asked.ref).dedupeKey).toBe(`start_worker:${owner}:change:${basis.ref}`);
    expect(w.body(owner, asked.ref)).toEqual({ format: "olive-author-request/v1", repository: SMOKE.repository, base_commit: "c".repeat(40), base_tree: "d".repeat(40), request: REQUEST });
    shipped(w, finish(w, asked.ref, "code_author"));
    expect(runs.map((runId) => indexed(w, runId))).toEqual([[null, null], [PR, "pr_merged"]]);
    expect(w.ledger.health()).toEqual({ writable: true });
  });
}

test("칸이 없는 부탁은 그대로다: 키와 답에 더해지는 것이 없고, 앞 말의 진단은 채우지 않으며 같은 말의 진단은 채운다", async () => {
  const w = world();
  const before = await w.diagnose();
  const { owner } = w.input();
  const same = (await w.start(owner, DIAGNOSE)).ref;
  const runs = [finish(w, before.ref, "diagnosis"), finish(w, same, "diagnosis")];
  const asked = await w.start(owner, change());
  expect(asked).toEqual(accepted());
  expect(w.request(owner, asked.ref).dedupeKey).toBe(`start_worker:${owner}:change`);
  shipped(w, finish(w, asked.ref, "code_author"));
  expect(runs.map((runId) => indexed(w, runId))).toEqual([[null, null], [PR, "pr_merged"]]);
});

test("가리킨 진단이 같은 말의 진단보다 앞선다", async () => {
  const w = world();
  const basis = await w.diagnose("alert");
  const { owner } = w.input();
  const same = (await w.start(owner, DIAGNOSE)).ref;
  const runs = [finish(w, basis.ref, "diagnosis"), finish(w, same, "diagnosis")];
  const asked = await w.start(owner, change({ diagnosis_ref: basis.ref }));
  shipped(w, finish(w, asked.ref, "code_author"));
  expect(runs.map((runId) => indexed(w, runId))).toEqual([[PR, "pr_merged"], [null, null]]);
});

// 저마다 이을 수 없는 참조 하나를 만든다. 색인에 줄이 있는 진단이면 그 실행도 낸다.
const UNFIT: Record<string, (w: World) => Promise<{ ref: unknown; runId?: string }>> = {
  "글자가 아님": async () => ({ ref: 7 }),
  "빈 글": async () => ({ ref: "" }),
  "참조의 꼴이 아님": async () => ({ ref: "지난번 진단" }),
  "없는 참조": async () => ({ ref: id() }),
  "진단이 아닌 작업": async (w) => {
    const { ref } = await w.start(w.input().owner, change());
    finish(w, ref, "code_author");
    return { ref };
  },
  "배정 전의 진단": async (w) => ({ ref: (await w.diagnose()).ref }),
  "아직 도는 진단": async (w) => {
    const { ref } = await w.diagnose();
    return { ref, runId: assigned(w, ref, "diagnosis").runId };
  },
  "결과 없이 끝난 진단": async (w) => {
    const { ref } = await w.diagnose();
    return { ref, runId: finish(w, ref, "diagnosis", "failed") };
  },
  "거둔 말의 진단": async (w) => {
    const { ref, owner } = await w.diagnose();
    const runId = finish(w, ref, "diagnosis");
    must(w.ledger.cancelInput(owner, NOW));
    return { ref, runId };
  },
  "잊은 말의 진단": async (w) => {
    const { ref, sourceRef } = await w.diagnose();
    const runId = finish(w, ref, "diagnosis");
    forget(w, sourceRef);
    return { ref, runId };
  },
  "같은 세션의 다른 말을 잊은 진단": async (w) => {
    const other = w.input();
    const { ref } = await w.diagnose();
    const runId = finish(w, ref, "diagnosis");
    forget(w, other.ref);
    return { ref, runId };
  },
  "기한이 지난 말의 진단": async (w) => {
    const { ref } = await w.diagnose("admin", NOW + 1_000);
    const runId = finish(w, ref, "diagnosis");
    w.state.now = NOW + 1_000;
    return { ref, runId };
  },
  "관리자의 말도 경보도 아닌 입력의 진단": async (w) => {
    const { ref } = await w.diagnose("admin-dm");
    return { ref, runId: finish(w, ref, "diagnosis") };
  },
};
for (const [name, make] of Object.entries(UNFIT)) {
  test(`이을 수 없으면 칸만 버리고 부탁은 받는다: ${name}`, async () => {
    const w = world();
    const { ref, runId } = await make(w);
    // 잊은 말이 있는 세션은 새 부탁을 받지 않으므로 다음 세션에서 부탁한다.
    w.rotate();
    const { owner } = w.input();
    const asked = await w.start(owner, change({ diagnosis_ref: ref }));
    // 아직 도는 진단은 자리를 쥐고 있어 기다린다는 칸이 더 붙는다.
    const { waiting: _, ...answer } = asked as typeof asked & { waiting?: string };
    expect(answer).toEqual(accepted("not_linked"));
    expect(w.request(owner, asked.ref).dedupeKey).toBe(`start_worker:${owner}:change:unlinked`);
    if (runId !== undefined) expect(indexed(w, runId)).toEqual([null, null]);
  });
}

test("참조를 버린 부탁의 PR은 같은 말의 다른 진단에도 적지 않는다", async () => {
  const w = world();
  const basis = await w.diagnose();
  const { owner } = w.input();
  const same = (await w.start(owner, DIAGNOSE)).ref;
  const runs = [finish(w, basis.ref, "diagnosis"), finish(w, same, "diagnosis")];
  must(w.ledger.cancelInput(basis.owner, NOW));
  const asked = await w.start(owner, change({ diagnosis_ref: basis.ref }));
  expect(asked).toEqual(accepted("not_linked"));
  shipped(w, finish(w, asked.ref, "code_author"));
  expect(runs.map((runId) => indexed(w, runId))).toEqual([[null, null], [null, null]]);
  expect(w.ledger.health()).toEqual({ writable: true });
});

test("같은 부탁을 다시 보내면 그사이 진단이 이을 수 있게 되거나 없게 돼도 처음의 연결로 답한다", async () => {
  const w = world();
  const [late, gone] = [await w.diagnose(), await w.diagnose()];
  finish(w, gone.ref, "diagnosis");
  const linking = w.input().owner;
  const linked = await w.start(linking, change({ diagnosis_ref: gone.ref }));
  expect(linked).toEqual(accepted("linked"));
  must(w.ledger.cancelInput(gone.owner, NOW));
  expect(await w.start(linking, change({ diagnosis_ref: gone.ref }))).toEqual(linked);
  const { owner } = w.input();
  const dropped = await w.start(owner, change({ diagnosis_ref: late.ref }));
  expect(dropped).toEqual(accepted("not_linked"));
  finish(w, late.ref, "diagnosis");
  expect(await w.start(owner, change({ diagnosis_ref: late.ref }))).toEqual(dropped);
});

test("맡긴 뒤 진단의 말을 잊으면 색인에 적지 않고, 게시와 병합의 기록은 그대로 된다", async () => {
  const w = world();
  const basis = await w.diagnose("alert");
  const runId = finish(w, basis.ref, "diagnosis");
  const asked = await w.start(w.input().owner, change({ diagnosis_ref: basis.ref }));
  const author = finish(w, asked.ref, "code_author");
  forget(w, basis.sourceRef);
  shipped(w, author);
  expect(indexed(w, runId)).toEqual([null, null]);
});

test("입력 하나에 작성은 여전히 하나다: 참조를 넣거나 빼거나 바꿔 다시 불러도 처음 작업과 처음의 연결이고, 다른 글이면 retry_conflict다", async () => {
  const w = world();
  const [one, two] = [await w.diagnose(), await w.diagnose()];
  for (const { ref } of [one, two]) finish(w, ref, "diagnosis");
  const { owner } = w.input();
  const first = await w.start(owner, change({ diagnosis_ref: one.ref }));
  expect(first).toEqual(accepted("linked"));
  expect(await w.start(owner, change({ diagnosis_ref: one.ref }))).toEqual({ ...accepted("linked"), ref: first.ref });
  expect(await w.start(owner, change({ diagnosis_ref: two.ref }))).toEqual({ ...accepted("not_linked"), ref: first.ref });
  expect(await w.start(owner, change())).toEqual({ ...accepted(), ref: first.ref });
  expect(await w.start(owner, change({ diagnosis_ref: one.ref }, "다른 것을 고친다"))).toEqual({ outcome: "refused", tool: "start_worker", reason: "retry_conflict", field: null, ref: first.ref } as never);
  const plain = w.input().owner;
  const unlinked = await w.start(plain, change());
  expect(await w.start(plain, change({ diagnosis_ref: one.ref }))).toEqual({ ...accepted("not_linked"), ref: unlinked.ref });
  // 처리기의 앞 조회를 지나친 둘째 줄도 장부가 받지 않는다.
  const { role, purpose, sourceRef, inputDigest } = w.request(owner, first.ref);
  const second = must(w.ledger.recordToolRequest({ ref: id(), owner, dedupeKey: `start_worker:${owner}:change`, role, purpose, sourceRef, inputDigest, sessionId: "s-1", callId: id(), now: NOW }));
  expect([second.outcome, second.request.ref]).toEqual(["conflict", first.ref]);
});

for (const name of ["뺀", "이은", "버린"]) {
  test(`진단을 ${name} 작성 뒤의 격리 읽기는 붙어 있는 읽기 작업자와 상관없이 change_requested이고 글을 저장하지 않는다. 작성을 끈 감독도 같다`, async () => {
    const w = world();
    const basis = await w.diagnose();
    finish(w, basis.ref, "diagnosis");
    const { owner } = w.input();
    await w.start(owner, change(name === "뺀" ? {} : { diagnosis_ref: name === "이은" ? basis.ref : id() }));
    const files = w.files();
    const refused = async () => {
      for (const readers of ["matched", "policy_mismatch"] as const) {
        w.state.readers = readers;
        for (const more of [{}, { kind: "issue" }]) expect<unknown>([readers, await w.start(owner, { ...READ, ...more })]).toEqual([readers, { outcome: "refused", tool: "start_worker", reason: "change_requested", field: null }]);
      }
      expect(w.files()).toEqual(files);
    };
    await refused();
    w.withoutAuthor();
    await refused();
    w.state.readers = "matched";
    expect(await w.start(w.input().owner, READ)).toEqual(accepted());
  });
}

test("다른 역할의 부탁에는 그 칸이 없다", async () => {
  const w = world();
  expect(await w.start(w.input().owner, { ...DIAGNOSE, diagnosis_ref: id() })).toEqual({ outcome: "refused", tool: "start_worker", reason: "unknown_field", field: "diagnosis_ref" } as never);
});
