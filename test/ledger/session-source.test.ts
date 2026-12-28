// 세션 전체로 본 원문의 수명(inputSource와 peekEndedInputs의 scope "session"·"result", 세션 박자가 읽는 sessionSource). 본체가 쓴 질문에는 같은 세션의 다른 입력에서 나온 내용이
// 섞일 수 있어, 그 세션에 넣은 입력 가운데 가장 이른 만료를 따르고 하나라도 잊으면 닫힌다. 실제 장부 파일에 공개 쓰기로 세션과 처리
// 위치를 적고 본다. 두 읽기는 늘 같은 입력을 닫혔다고 해야 하므로 view가 물을 때마다 대조한다.
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { type Ledger, LedgerInputError, loadMigrations, SOURCE_SCOPES, type SourceScope } from "../../src/ledger/index.ts";
import { beginSession, digest, id, must, NOW, open, ready, tempDir, tempPath } from "./helpers.ts";

const HOUR = 3_600_000;

function world(options: Parameters<typeof open>[1] = {}) {
  const clock = { now: NOW };
  const ledger = ready(open(tempPath(), { clock: () => clock.now, ...options }));
  const owners: string[] = [];
  let seq = 0;
  return {
    ledger,
    clock,
    // 입력 하나를 받는다. 순번은 받은 차례(1부터)다.
    input(expiresAt: number) {
      const owner = id();
      const ref = `inbox/${owner}`;
      must(ledger.enqueueInput({ requestId: owner, source: "admin-dm", sourceRef: { ref, expiresAt }, receivedAt: NOW }));
      owners.push(owner);
      seq += 1;
      return { owner, ref, seq };
    },
    forget(sourceRef: string, now = clock.now) {
      const jobId = id();
      must(ledger.applyFrontDoorForget({ sender: "front-door", jobId, requestDigest: digest(`forget ${jobId}`), sourceRef, now }));
    },
    // 그 입력의 수명. 같은 시각의 목록과 어느 scope에서든 어긋나면 던진다.
    view(owner: string, now: number, scope: SourceScope = "session") {
      for (const each of SOURCE_SCOPES) {
        const listed = ledger.peekEndedInputs({ now, scope: each });
        if (!listed.known) throw new Error("목록 모름");
        const single = owners.filter((requestId) => {
          const read = ledger.inputSource({ requestId, now, scope: each });
          if (!read.known || read.value === null) throw new Error("수명 모름");
          return read.value.ended;
        });
        expect([...listed.value].sort(), each).toEqual(single.sort());
      }
      const read = ledger.inputSource({ requestId: owner, now, scope });
      return read.known ? read.value : read;
    },
  };
}
const inserted = (ledger: Ledger, sessionId: string, seq: number) => must(ledger.setProcessedSeq({ sessionId, processedSeq: seq }));

test("같은 세션의 가장 이른 만료를 따른다: 23시간에 받은 B의 수명은 0시간에 받은 A의 만료에 끝난다. 부탁한 입력 하나로 보면 그대로다", () => {
  const w = world();
  const a = w.input(NOW + 168 * HOUR);
  const b = w.input(NOW + 191 * HOUR);
  const s = beginSession(w.ledger);
  inserted(w.ledger, s.sessionId, b.seq);
  expect(w.view(b.owner, NOW + 168 * HOUR - 1)).toEqual({ expiresAt: NOW + 168 * HOUR, ended: false });
  expect(w.view(b.owner, NOW + 168 * HOUR)).toEqual({ expiresAt: NOW + 168 * HOUR, ended: true });
  expect(w.view(b.owner, NOW + 168 * HOUR, "input")).toEqual({ expiresAt: NOW + 191 * HOUR, ended: false });
  expect(w.view(a.owner, NOW + 168 * HOUR, "input")).toEqual({ expiresAt: NOW + 168 * HOUR, ended: true });
});

test("결과로 보면 만료와 취소는 부탁한 입력의 것만 닫고, 잊음은 같은 세션의 어느 말이든 닫는다. 다른 세션의 결과는 그대로다", () => {
  const w = world();
  const a = w.input(NOW + 5 * HOUR);
  const b = w.input(NOW + 50 * HOUR);
  const c = w.input(NOW + 50 * HOUR);
  // 넣었다는 영수증이 아직 오지 않은 입력.
  const late = w.input(NOW + 50 * HOUR);
  const first = beginSession(w.ledger);
  inserted(w.ledger, first.sessionId, b.seq);
  const second = beginSession(w.ledger, { previous: first });
  inserted(w.ledger, second.sessionId, c.seq);
  must(w.ledger.cancelInput(a.owner, NOW));
  expect(w.view(a.owner, NOW, "result")).toEqual({ expiresAt: NOW + 5 * HOUR, ended: true });
  // 앞말의 만료가 지나도 뒷말의 결과는 자기 만료까지 읽힌다.
  expect(w.view(b.owner, NOW + 6 * HOUR, "result")).toEqual({ expiresAt: NOW + 50 * HOUR, ended: false });
  expect(w.view(b.owner, NOW + 50 * HOUR, "result")).toEqual({ expiresAt: NOW + 50 * HOUR, ended: true });
  w.forget(a.ref);
  expect(w.view(b.owner, NOW, "result")).toEqual({ expiresAt: NOW + 50 * HOUR, ended: true });
  for (const other of [c, late]) expect(w.view(other.owner, NOW, "result")).toEqual({ expiresAt: NOW + 50 * HOUR, ended: false });
  w.forget(c.ref);
  expect(w.view(late.owner, NOW, "result")).toEqual({ expiresAt: NOW + 50 * HOUR, ended: true });
});

test("세션에 넣은 말들의 수명: 가장 이른 만료와 잊음을 내고, 다른 세션의 말과 영수증이 오지 않은 말은 세지 않는다. 시작한 적 없는 실행은 null이다", () => {
  const w = world();
  const a = w.input(NOW + 50 * HOUR);
  const b = w.input(NOW + 5 * HOUR);
  const c = w.input(NOW + 9 * HOUR);
  const of = (runId: string) => w.ledger.sessionSource({ runId });
  const value = (expiresAt: number | null, forgotten: boolean) => ({ known: true, value: { expiresAt, forgotten } }) as const;
  const first = beginSession(w.ledger);
  expect(of(first.runId)).toEqual(value(null, false));
  inserted(w.ledger, first.sessionId, b.seq);
  must(w.ledger.cancelInput(a.owner, NOW));
  w.forget(c.ref);
  expect(of(first.runId)).toEqual(value(NOW + 5 * HOUR, false));
  const second = beginSession(w.ledger, { previous: first });
  expect(of(second.runId)).toEqual(value(null, false));
  inserted(w.ledger, second.sessionId, c.seq);
  expect(of(second.runId)).toMatchObject({ known: true, value: { forgotten: true } });
  expect(of(first.runId)).toEqual(value(NOW + 5 * HOUR, false));
  w.forget(a.ref);
  expect(of(first.runId)).toMatchObject({ known: true, value: { forgotten: true } });
  expect(of(id())).toEqual({ known: true, value: null });
  expect(() => w.ledger.sessionSource({ runId: "세션" })).toThrow(LedgerInputError);
});

test("보냈고 답을 모르는 말을 실으면 처리 위치 뒤라도 그 세션의 수명에 센다. 장부는 그것을 기억하지 않는다", () => {
  const w = world();
  const [a, b, c] = [w.input(NOW + 50 * HOUR), w.input(NOW + 5 * HOUR), w.input(NOW + 9 * HOUR)];
  const s = beginSession(w.ledger);
  inserted(w.ledger, s.sessionId, a.seq);
  const of = (unsettled?: readonly number[]) => w.ledger.sessionSource({ runId: s.runId, ...(unsettled === undefined ? {} : { unsettled }) });
  const value = (expiresAt: number, forgotten: boolean) => ({ known: true, value: { expiresAt, forgotten } }) as const;
  expect(of([b.seq])).toEqual(value(NOW + 5 * HOUR, false));
  expect(of([c.seq])).toEqual(value(NOW + 9 * HOUR, false));
  w.forget(c.ref);
  expect(of([c.seq])).toMatchObject({ known: true, value: { forgotten: true } });
  for (const none of [undefined, []]) expect(of(none)).toEqual(value(NOW + 50 * HOUR, false));
  expect(() => of(["1"] as never)).toThrow(LedgerInputError);
  expect(() => of("1" as never)).toThrow(LedgerInputError);
});

test("하나라도 잊으면 닫힌다: 먼저 넣은 입력이든 나중에 넣은 입력이든 같다. 취소는 그 입력만 닫는다", () => {
  for (const [name, pick] of [["먼저", 0], ["나중", 2]] as const) {
    const w = world();
    const all = [w.input(NOW + 9 * HOUR), w.input(NOW + 9 * HOUR), w.input(NOW + 9 * HOUR)];
    const s = beginSession(w.ledger);
    inserted(w.ledger, s.sessionId, 3);
    must(w.ledger.cancelInput(all[pick]!.owner, NOW));
    expect(w.view(all[1]!.owner, NOW), name).toEqual({ expiresAt: NOW + 9 * HOUR, ended: false });
    expect(w.view(all[pick]!.owner, NOW), name).toMatchObject({ ended: true });
    w.forget(all[pick]!.ref);
    // 잊은 때보다 이른 시각으로 물어도 닫혀 있다.
    for (const now of [NOW, NOW - 1]) expect(w.view(all[1]!.owner, now), name).toMatchObject({ ended: true });
    expect(w.view(all[1]!.owner, NOW, "input"), name).toEqual({ expiresAt: NOW + 9 * HOUR, ended: false });
  }
});

test("다른 세션의 입력은 세지 않는다: 앞 세션의 입력을 잊거나 만료돼도 다음 세션의 질문은 그대로이고, 그 반대도 같다", () => {
  const w = world();
  const a = w.input(NOW + 5 * HOUR);
  const b = w.input(NOW + 50 * HOUR);
  const first = beginSession(w.ledger);
  inserted(w.ledger, first.sessionId, a.seq);
  const second = beginSession(w.ledger, { previous: first });
  inserted(w.ledger, second.sessionId, b.seq);
  expect(w.view(b.owner, NOW + 5 * HOUR)).toEqual({ expiresAt: NOW + 50 * HOUR, ended: false });
  w.forget(b.ref);
  expect(w.view(a.owner, NOW)).toEqual({ expiresAt: NOW + 5 * HOUR, ended: false });
  expect(w.view(b.owner, NOW)).toMatchObject({ ended: true });
});

test("넣었다는 영수증이 아직 오지 않은 입력은 지금 세션의 것으로 본다", () => {
  const w = world();
  const a = w.input(NOW + 5 * HOUR);
  const b = w.input(NOW + 50 * HOUR);
  const s = beginSession(w.ledger);
  inserted(w.ledger, s.sessionId, a.seq);
  expect(w.view(b.owner, NOW)).toEqual({ expiresAt: NOW + 5 * HOUR, ended: false });
  // 영수증이 오기 전의 b는 앞서 넣은 a의 수명을 줄이지 않는다.
  w.forget(b.ref);
  expect(w.view(a.owner, NOW)).toEqual({ expiresAt: NOW + 5 * HOUR, ended: false });
  w.forget(a.ref);
  expect(w.view(b.owner, NOW)).toMatchObject({ ended: true });
});

test("영수증이 아직 오지 않은 입력은 앞서 넣은 입력이나 앞에서 기다리는 입력을 잊으면 닫힌다. 스스로는 잊지도 만료되지도 않았다", () => {
  for (const pick of [0, 1]) {
    const w = world();
    const all = [w.input(NOW + 50 * HOUR), w.input(NOW + 50 * HOUR), w.input(NOW + 50 * HOUR)];
    const s = beginSession(w.ledger);
    inserted(w.ledger, s.sessionId, 1);
    expect(w.view(all[2]!.owner, NOW)).toEqual({ expiresAt: NOW + 50 * HOUR, ended: false });
    w.forget(all[pick]!.ref);
    expect(w.view(all[2]!.owner, NOW)).toMatchObject({ ended: true });
    expect(w.view(all[2]!.owner, NOW, "input")).toEqual({ expiresAt: NOW + 50 * HOUR, ended: false });
  }
});

test("넣지 않고 지나간 말은 잊어도 세지 않는다. 답을 모르는 말은 세고, 다시 연 장부는 지나간 말도 센다", () => {
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => NOW }));
  const refs = [1, 2, 3, 4].map(() => {
    const requestId = id();
    must(ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref: `inbox/${requestId}`, expiresAt: NOW + 9 * HOUR }, receivedAt: NOW }));
    return `inbox/${requestId}`;
  });
  const s = beginSession(ledger);
  must(ledger.setProcessedSeq({ sessionId: s.sessionId, processedSeq: 1, unsettled: [1] }));
  must(ledger.setProcessedSeq({ sessionId: s.sessionId, processedSeq: 4, unsettled: [3, 4] }));
  const forget = (target: Ledger, ref: string) => must(target.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest(`forget ${ref}`), sourceRef: ref, now: NOW }));
  const forgotten = (target: Ledger) => target.sessionSource({ runId: s.runId });
  forget(ledger, refs[1]!);
  expect(forgotten(ledger)).toEqual({ known: true, value: { expiresAt: NOW + 9 * HOUR, forgotten: false } });
  // 마지막 말에서 본 두 읽기. countPassedOver를 실은 답은 지나간 말을 기억하지 못하는 다시 연 장부의 답과 같아야 한다.
  const requestId = refs[3]!.slice("inbox/".length);
  const closed = (target: Ledger, over: { countPassedOver?: boolean } = {}) => {
    const listed = SOURCE_SCOPES.map((scope) => target.peekEndedInputs({ now: NOW, scope, ...over }));
    return [target.peekForgottenBesideStrict({ requestId, ...over }), ...listed.map((read) => read.known && read.value.includes(requestId))];
  };
  const counted = closed(ledger, { countPassedOver: true });
  expect(closed(ledger)).toEqual([{ known: true, value: false }, false, false, false]);
  expect(closed(ledger, { countPassedOver: false })).toEqual(closed(ledger));
  expect(() => closed(ledger, { countPassedOver: 1 as never })).toThrow(LedgerInputError);
  ledger.close();
  const again = ready(open(path, { clock: () => NOW }));
  expect(forgotten(again)).toMatchObject({ known: true, value: { forgotten: true } });
  expect(counted).toEqual(closed(again));
  expect(counted[0]).toEqual({ known: true, value: true });
  again.close();

  const other = world();
  const [first, passed, unknown, last] = [1, 2, 3, 4].map(() => other.input(NOW + 9 * HOUR));
  const t = beginSession(other.ledger);
  must(other.ledger.setProcessedSeq({ sessionId: t.sessionId, processedSeq: last!.seq, unsettled: [first!.seq, unknown!.seq, last!.seq] }));
  other.forget(passed!.ref);
  expect(other.view(last!.owner, NOW, "result")).toMatchObject({ ended: false });
  other.forget(unknown!.ref);
  expect(other.view(last!.owner, NOW, "result")).toMatchObject({ ended: true });
});

test("처음 맡은 실행을 실으면 그 앞 세션의 처리 위치를 올린다. 뒤의 세션, 같은 세션, 다른 실행기, 모르는 실행이면 아무것도 바꾸지 않는다", () => {
  const w = world();
  const a = w.input(NOW + 9 * HOUR);
  const first = beginSession(w.ledger);
  const second = beginSession(w.ledger, { previous: first });
  const processed = () => {
    const view = w.ledger.queueView();
    return view.known ? view.value.inputs.processedSeq : view;
  };
  for (const [sessionId, firstRunId] of [[first.sessionId, second.runId], [second.sessionId, second.runId], [second.sessionId, id()]] as const) {
    expect(w.ledger.setProcessedSeq({ sessionId, processedSeq: a.seq, firstRunId })).toEqual({ ok: false, reason: "reference_mismatch" });
  }
  expect(processed()).toBe(0);
  must(w.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: a.seq, firstRunId: first.runId }));
  expect(processed()).toBe(a.seq);
  w.forget(a.ref);
  const forgotten = (runId: string) => w.ledger.sessionSource({ runId });
  expect(forgotten(first.runId)).toMatchObject({ known: true, value: { forgotten: true } });
  expect(forgotten(second.runId)).toMatchObject({ known: true, value: { forgotten: false } });
});

test("잊은 대기 말은 잊은 때보다 이른 시계로 다시 연 장부에서도 대기열에 들지 않아 뒷말을 막지 않는다", () => {
  const path = tempPath();
  const ledger = ready(open(path, { clock: () => NOW + HOUR }));
  const add = () => {
    const requestId = id();
    must(ledger.enqueueInput({ requestId, source: "admin-dm", sourceRef: { ref: `inbox/${requestId}`, expiresAt: NOW + 9 * HOUR }, receivedAt: NOW }));
    return requestId;
  };
  const [gone, next] = [add(), add()];
  must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget"), sourceRef: `inbox/${gone}`, now: NOW + HOUR }));
  ledger.close();
  const again = ready(open(path, { clock: () => NOW }));
  const view = again.queueView();
  expect(view.known && [view.value.inputs.pending.map((each) => each.requestId), view.value.inputs.expired]).toEqual([[next], [gone]]);
});

test("영수증을 잃고 세션이 바뀌어도 부탁을 낸 세션의 입력을 본다", () => {
  const w = world();
  const a = w.input(NOW + 5 * HOUR);
  const b = w.input(NOW + 50 * HOUR);
  const first = beginSession(w.ledger);
  inserted(w.ledger, first.sessionId, a.seq);
  must(
    w.ledger.recordToolRequest({ ref: id(), owner: b.owner, dedupeKey: "start_worker:x", role: "diagnosis", purpose: "diagnose", sourceRef: `results/${id()}`, inputDigest: digest("q"), sessionId: first.sessionId, callId: id(), now: NOW }),
  );
  const second = beginSession(w.ledger, { previous: first });
  inserted(w.ledger, second.sessionId, b.seq);
  expect(w.view(b.owner, NOW)).toEqual({ expiresAt: NOW + 5 * HOUR, ended: false });
  w.forget(a.ref);
  expect(w.view(b.owner, NOW)).toMatchObject({ ended: true });
});

test("세션을 시작하기 전에 이미 만료된 입력은 넣은 적이 없어 새 세션의 질문을 닫지 않는다", () => {
  const w = world();
  w.input(NOW + HOUR);
  const b = w.input(NOW + 50 * HOUR);
  w.clock.now = NOW + 2 * HOUR;
  const s = beginSession(w.ledger, { now: NOW + 2 * HOUR });
  inserted(w.ledger, s.sessionId, b.seq);
  expect(w.view(b.owner, NOW + 2 * HOUR)).toEqual({ expiresAt: NOW + 50 * HOUR, ended: false });
});

test("세션이 없는 장부에서는 그 입력 하나의 수명이고, 접수하지 않은 입력은 null이다", () => {
  const w = world();
  const a = w.input(NOW + HOUR);
  const b = w.input(NOW + 5 * HOUR);
  w.forget(a.ref);
  expect(w.view(b.owner, NOW)).toEqual({ expiresAt: NOW + 5 * HOUR, ended: false });
  expect(w.ledger.inputSource({ requestId: id(), now: NOW, scope: "session" })).toEqual({ known: true, value: null });
});

test("잊음 칸이 없는 앞 판의 장부에서는 당겨진 만료로 세션을 닫는다", () => {
  const w = world({ migrations: loadMigrations().slice(0, 15) });
  const a = w.input(NOW + 9 * HOUR);
  const b = w.input(NOW + 9 * HOUR);
  const s = beginSession(w.ledger);
  inserted(w.ledger, s.sessionId, b.seq);
  w.clock.now = NOW + 1;
  w.forget(a.ref);
  expect(w.view(b.owner, NOW + 1)).toMatchObject({ ended: true });
});

test("정리의 읽기 셋은 실패하면 known: false이고 장부를 고장으로 표시하지 않아, 같은 장부가 다음 읽기에 답한다. 정한 것 밖의 scope는 던진다", () => {
  let fail = false;
  const w = world({
    faults: {
      at(point) {
        if (fail && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
      },
    },
  });
  w.input(NOW + HOUR);
  const reads = [() => w.ledger.peekEndedInputs({ now: NOW, scope: "session" }), () => w.ledger.peekEndedInputs({ now: NOW, scope: "input" }), () => w.ledger.peekReportedResults(), () => w.ledger.peekReplyRetention()];
  fail = true;
  for (const read of reads) expect(read()).toEqual({ known: false, reason: "io" });
  expect(w.ledger.health()).toMatchObject({ writable: true });
  fail = false;
  expect(reads.map((read) => read())).toEqual([
    { known: true, value: [] },
    { known: true, value: [] },
    { known: true, value: { refs: [], held: false } },
    { known: true, value: { rows: [], held: false } },
  ]);
  expect(() => w.ledger.peekEndedInputs({ now: NOW, scope: "all" as never })).toThrow(LedgerInputError);
  expect(() => w.ledger.inputSource({ requestId: id(), now: NOW, scope: "all" as never })).toThrow(LedgerInputError);
});

test("첫 설치 시각은 사본에서도 원본의 것이고, 마지막 시각은 입력·실행기의 연락·만료 관측 가운데 가장 늦은 것이다. 아무것도 없으면 null이다", () => {
  const w = world();
  w.clock.now = NOW + HOUR;
  expect([w.ledger.peekInstalledAt(), w.ledger.peekLastSeenAt()]).toEqual([{ known: true, value: NOW }, { known: true, value: null }]);
  w.input(NOW + 9 * HOUR);
  expect(w.ledger.peekLastSeenAt()).toEqual({ known: true, value: NOW });
  void w.ledger.nonceStore().consume("executor/session/0/store-s", "cd".repeat(16), NOW + 2 * HOUR);
  expect(w.ledger.peekLastSeenAt()).toEqual({ known: true, value: NOW + 2 * HOUR });
  const path = join(tempDir(), "copy.db");
  const snapshot = w.ledger.createSnapshot({ path, maxBytes: 64 * 1024 * 1024 });
  if (!snapshot.ok) throw new Error(snapshot.reason);
  expect(open(path, { clock: () => NOW + 5 * HOUR }).peekInstalledAt()).toEqual({ known: true, value: NOW });
});

test("sessionSource가 실패해도 장부는 쓸 수 있고 접수 허가가 남는다. 이미 고장인 장부는 값을 내지 않는다", () => {
  let failing = false;
  const faults = {
    at(point: string) {
      if (point === "read" && failing) throw new Error("읽기 오류");
    },
  };
  const w = world({ faults });
  const { runId } = beginSession(w.ledger);
  const read = () => w.ledger.sessionSource({ runId });
  failing = true;
  expect(read()).toMatchObject({ known: false });
  failing = false;
  expect([w.ledger.health(), w.ledger.intakeOpen()]).toEqual([{ writable: true }, true]);
  expect(read()).toMatchObject({ known: true, value: { forgotten: false } });
  // 다른 읽기의 실패는 장부를 고장으로 표시한다.
  failing = true;
  expect(w.ledger.liveSession()).toMatchObject({ known: false });
  failing = false;
  expect(w.ledger.intakeOpen()).toBe(false);
  expect(read()).toMatchObject({ known: false });
});

test("잊음을 가르는 조회가 실패하면 잊은 말이 없을 때의 답을 내고 장부와 접수 허가는 그대로다. 부탁한 입력의 만료와 취소는 여전히 닫는다", () => {
  let failing = false;
  const faults = {
    at(point: string) {
      if (point === "forget_read" && failing) throw new Error("읽기 오류");
    },
  };
  const w = world({ faults });
  const [gone, asked, soon, passed, last] = [9, 9, 1, 9, 9].map((hours) => w.input(NOW + hours * HOUR));
  const first = beginSession(w.ledger);
  must(w.ledger.setProcessedSeq({ sessionId: first.sessionId, processedSeq: 3 }));
  w.forget(gone!.ref);
  const beside = () => w.ledger.peekForgottenBeside({ requestId: asked!.owner });
  expect(w.view(asked!.owner, NOW, "result")).toMatchObject({ ended: true });
  expect(beside()).toEqual({ known: true, value: true });
  failing = true;
  expect(w.view(asked!.owner, NOW, "result")).toEqual({ expiresAt: NOW + 9 * HOUR, ended: false });
  expect(w.view(soon!.owner, NOW + HOUR, "result")).toMatchObject({ ended: true });
  expect(beside()).toEqual({ known: true, value: false });
  // 처음 맡은 실행의 세션을 모르면 그 영수증을 넘긴다. 처리 위치는 이번 실행의 영수증이 올린다.
  const second = beginSession(w.ledger, { previous: first });
  expect(w.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: 4, firstRunId: first.runId })).toEqual({ ok: false, reason: "reference_mismatch" });
  // 지나간 말이 무엇인지 모르면 넣은 것으로 센다.
  must(w.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: last!.seq, unsettled: [last!.seq] }));
  failing = false;
  expect(w.view(last!.owner, NOW, "result")).toMatchObject({ ended: false });
  w.forget(passed!.ref);
  expect(w.view(last!.owner, NOW, "result")).toMatchObject({ ended: true });
  expect([w.ledger.health(), w.ledger.intakeOpen()]).toEqual([{ writable: true }, true]);
});

test("잊음을 가르는 조회의 실패가 열린 트랜잭션까지 되돌렸으면 이어 쓰지 않고 장부를 고장으로 표시한다", () => {
  let db: Database | null = null;
  let failing = false;
  const faults = {
    onOpen: (opened: Database) => void (db = opened),
    at(point: string) {
      if (point !== "forget_read" || !failing) return;
      // SQLite가 읽기 오류에서 스스로 되돌린 것과 같다.
      db!.run("ROLLBACK");
      throw new Error("읽기 오류");
    },
  };
  const w = world({ faults });
  const a = w.input(NOW + HOUR);
  const s = beginSession(w.ledger);
  failing = true;
  expect(w.ledger.setProcessedSeq({ sessionId: s.sessionId, processedSeq: a.seq, unsettled: [a.seq] })).toEqual({ ok: false, reason: "ledger_unwritable" });
  expect(db!.query("SELECT processed_seq FROM sessions").all()).toEqual([{ processed_seq: 0 }]);
  expect(w.ledger.intakeOpen()).toBe(false);
});
