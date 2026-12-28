// request_reply 처리기 후보(reply-tool.ts) 시험: 실제 장부·파일 결과 보관소·현관 링크 위에서 거절 갈래(세션 문맥 모름, 문맥 꼴, 정지·정지 모름,
// 인자 꼴 밖, 지난 세션, 남의 입력)는 장부를 한 번도 부르지 않고, 같은 호출 ID는 새 처리기에서도 같은 job_id이며, 현관의 확정 거절은 성공과
// 다른 거절이고, 정지 중 계속(접수 닫힘)에서는 출력이 나가지 않고, 다시 열리면 다시 내기 루프가 같은 job_id로 낸다. 첫 호출이 장부 모름이면
// 루프의 처음 걸음이 세션·정지·입력을 다시 본다. 현관 쪽은 계약 공개 면으로 봉한 봉투로 흉내 낸다. ID·시각은 지어낸 값이다.
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { ledgerCandidates } from "../../../src/supervisor/frontdoor/candidates.ts";
import { type IntakeGate, ledgerAuthority } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { CLOSED_REPLY_SESSION, createRequestReply, REPLY_WITHHELD_NOTICE, type ReplyCallContext, type ReplySession, type ReplySessionPort, type ReplyStop, type ReplyToolRefusal } from "../../../src/supervisor/frontdoor/reply-tool.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { refusesFailureField } from "../../../src/session/turn-report.ts";
import { beginSession, digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";
import { type ScanResult, scanText } from "../../../src/secret-scan/scan.ts";
import * as plants from "../../secret-scan/plants.ts";

const POLICY = "policy-7";
const HOUR = 3_600_000;
const CONFIRMED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };
const SESSION = { id: "session-a", generation: 3 };

async function world(sessionPort?: (ctx: ReplyCallContext) => ReplySessionPort, screen?: (text: string) => ScanResult, starts?: boolean) {
  const time = { now: NOW };
  // once가 켜져 있으면 다음 등록 조회 한 번이 던진다(처리기가 장부 모름으로 끝나는 첫 호출).
  // epoch는 장부가 내는 실행 세대에 더하는 수다. unreadable이면 답 글 파일을 읽지 못하고, away면 지금 현관 링크가 없다.
  // refuse면 장부가 새 등록을 적지 않는다. forget이면 잊음을 가르는 조회만 실패한다.
  const fail = { once: false, epoch: 0, unreadable: false, away: false, refuse: false, forget: false };
  const real = ready(
    open(tempPath(), {
      clock: () => time.now,
      faults: {
        at: (point) => {
          if (fail.forget && point === "forget_read") throw new Error("읽기 오류");
        },
      },
    }),
  );
  // 처리기가 장부를 부른 수. 거절 갈래는 0이어야 한다.
  const calls: string[] = [];
  const ledger = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (fail.once && prop === "frontDoorReplyCandidate") {
        return () => {
          fail.once = false;
          throw new Error("장부");
        };
      }
      if (fail.refuse && prop === "recordFrontDoorOutput") return () => ({ ok: false, reason: "intake_closed" });
      if (fail.epoch !== 0 && prop === "runEpoch") return () => ({ known: true, value: (real.runEpoch() as { value: number }).value + fail.epoch });
      return typeof value === "function" ? (...args: unknown[]) => (calls.push(String(prop)), value.apply(target, args)) : value;
    },
  }) as Ledger;
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  const backend = { ...made.backend, read: (key: string) => (fail.unreadable ? ({ status: "unknown", reason: "io" } as const) : made.backend.read(key)) };
  const supervisor = generateKeyPairSync("ed25519");
  const front = generateKeyPairSync("ed25519");
  const sent: Envelope[] = [];
  const gate: { open: boolean; stop: number | null } = { open: true, stop: 0 };
  const respond = { effect: (): JobStatus | null => CONFIRMED, lookup: (): JobStatus | null => ({ state: "unknown" }) };
  const intake: IntakeGate = { intakeOpen: () => gate.open, stopGeneration: () => gate.stop };
  const fromFront = (action: string, body: unknown): Envelope =>
    FRONTDOOR_CONTRACT.seal({ sender: "front-door", recipient: "supervisor", action, request_id: id(), issued_at: time.now, nonce: randomBytes(16).toString("hex"), body }, front.privateKey);
  let link!: FrontDoorLink;
  link = createFrontDoorLink({
    now: () => time.now,
    frontDoorKey: () => front.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: POLICY,
    // 송신기의 gate와 같은 객체다(runtime/boot.md 정한 것 12).
    authority: ledgerAuthority(real, intake),
    nonces: createNonceBook(() => time.now),
    send: (envelope) => {
      sent.push(envelope);
      const action = envelope.header.action;
      if (action === "handshake_reply" || action === "candidate_chunk") return;
      const body = envelope.body as { job_id: string; action?: string; request_digest?: string };
      const isLookup = action === "job_lookup";
      const job = isLookup ? { job_id: body.job_id, action: body.action as string, request_digest: body.request_digest as string } : { job_id: body.job_id, action, request_digest: envelope.header.body_digest };
      const status = (isLookup ? respond.lookup : respond.effect)();
      if (status === null) return;
      queueMicrotask(() => void link.receive(fromFront("job_status", { in_reply_to: envelope.header.request_id, ...job, status })));
    },
    answers: ledgerAnswers(real),
    effects: { apply: () => ({ state: "unknown" }) },
    candidates: ledgerCandidates({ ledger: real, backend, gate: intake, now: () => time.now, observe: () => undefined }),
    setTimer: (ms, fire) => {
      const t = setTimeout(fire, ms);
      return () => clearTimeout(t);
    },
    replyWaitMs: 20,
  });
  await link.receive(fromFront("handshake", { policy_revision: POLICY }));
  sent.length = 0;
  const inputJobId = id();
  const inputRef = `source-store/${id()}`;
  expect(
    must(
      real.applyFrontDoorInput({
        sender: "front-door",
        jobId: inputJobId,
        requestDigest: digest(`input_submit ${inputJobId}`),
        stopGeneration: 0,
        source: "admin",
        sourceRef: { ref: inputRef, digest: digest(`source ${inputJobId}`), expiresAt: NOW + HOUR },
        now: NOW,
      }),
    ).job.outcome,
  ).toBe("queued");
  const ctx: ReplyCallContext = { session: SESSION, inputJobId, callId: id() };
  const stop: { value: () => ReplyStop } = { value: () => ({ known: true, stopped: false }) };
  const live: { session: ReplySession | null; input: string | null } = { session: SESSION, input: inputJobId };
  const port = sessionPort?.(ctx) ?? {
    context: () => ({ known: true, value: ctx }),
    liveSession: () => ({ known: true, value: live.session }),
    processingInput: () => ({ known: true, value: live.input }),
  };
  // 같은 장부·링크·포트 위의 새 처리기. 처리기가 상태를 갖지 않음을 보는 데 쓴다.
  const make = () =>
    createRequestReply({
      session: port,
      stop: () => stop.value(),
      ...(screen === undefined ? {} : { screen }),
      ...(starts === undefined ? {} : { starts }),
      replies: { ledger, gate: intake, current: () => (fail.away ? undefined : link), now: () => time.now, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend },
    });
  const tool = make();
  const replySends = () => sent.filter((e) => e.header.action === "reply_candidate").length;
  return { ledger: real, time, inputRef, calls, fail, sent, gate, respond, ctx, stop, live, tool, make, replySends };
}

test("세션 문맥 모름(세션 계약 전의 닫힌 포트): unknown이고 장부 호출·송신이 0이다", async () => {
  const w = await world(() => CLOSED_REPLY_SESSION);
  expect((await w.tool.call({}, { text: "답" })).answer).toEqual({ outcome: "unknown", tool: "request_reply" });
  expect(w.calls).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("문맥 꼴 밖·정지·정지 모름: 거절이고 장부 호출이 0이다", async () => {
  const bad = await world((ctx) => ({ ...CLOSED_REPLY_SESSION, context: () => ({ known: true, value: { ...ctx, callId: "not-a-uuid" } }) }));
  expect((await bad.tool.call({}, { text: "답" })).answer).toMatchObject({ outcome: "refused", reason: "context_invalid" });
  const w = await world();
  for (const [stop, reason] of [
    [() => ({ known: true, stopped: true }), "stopped"],
    [() => ({ known: false }), "stop_unknown"],
    [() => { throw new Error("정지 읽기"); }, "stop_unknown"],
    [() => ({ known: true, stopped: "no" }), "stop_unknown"],
  ] as [() => ReplyStop, ReplyToolRefusal][]) {
    w.stop.value = stop;
    expect((await w.tool.call({}, { text: "답" })).answer).toEqual({ outcome: "refused", tool: "request_reply", reason, field: null });
  }
  expect([...bad.calls, ...w.calls]).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("인자 꼴 밖(텍스트 하나 밖의 칸, 텍스트가 아님, 빈 글, 상한 초과): 거절이고 장부 호출이 0이다", async () => {
  const w = await world();
  const cases: [unknown, ReplyToolRefusal, string | null][] = [
    [{ text: "답", channel: "c-1" }, "unknown_field", "channel"],
    [{ text: "답", url: "https://example.invalid" }, "unknown_field", "url"],
    [{ text: "답", input_job_id: w.ctx.inputJobId }, "unknown_field", "input_job_id"],
    [{ text: 7 }, "malformed_argument", "text"],
    [{}, "malformed_argument", "text"],
    ["답", "malformed_argument", null],
    [{ text: "" }, "malformed_argument", "text"],
    [{ text: "\ud800" }, "malformed_argument", "text"],
    [{ text: "가".repeat(100_000) }, "too_large", "text"],
  ];
  for (const [args, reason, field] of cases) {
    expect({ args: typeof args, answer: (await w.tool.call({}, args)).answer }).toEqual({ args: typeof args, answer: { outcome: "refused", tool: "request_reply", reason, field } });
  }
  // 까닭 칸을 떼지 않는 감독의 거절이다. 세션 실행기는 이 거절만 보고 칸 없이 다시 낸다.
  const withField = (await w.tool.call({}, { text: "답", turn_failure: "rate_limit" })).answer;
  const refusals = [withField, ...(await Promise.all(cases.map(async ([args]) => (await w.tool.call({}, args)).answer)))];
  expect(refusals.map((answer) => refusesFailureField(JSON.stringify(answer)))).toEqual([true, ...cases.map(() => false)]);
  expect(w.calls).toEqual([]);
  expect(w.sent).toEqual([]);
});

test("목적: 켠 감독은 start를 그대로 내고 없으면 answer이며 모르는 값은 장부 없이 거절한다. 끈 감독은 어떤 값이 와도 answer로 낸다", async () => {
  const purposes = (w: Awaited<ReturnType<typeof world>>) => w.sent.filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { purpose: string }).purpose);
  for (const [args, purpose] of [[{ purpose: "start" }, "start"], [{ purpose: "answer" }, "answer"], [{}, "answer"]] as const) {
    const on = await world(undefined, undefined, true);
    expect((await on.tool.call({}, { text: "조사를 시작했어요", ...args })).answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
    expect([args, purposes(on)]).toEqual([args, [purpose]]);
  }
  const strict = await world(undefined, undefined, true);
  for (const purpose of ["Start", "", null, 1, ["start"]]) expect((await strict.tool.call({}, { text: "답", purpose })).answer).toEqual({ outcome: "refused", tool: "request_reply", reason: "malformed_argument", field: "purpose" });
  expect([strict.calls, strict.sent]).toEqual([[], []]);
  for (const purpose of ["start", "answer", "Start", null]) {
    const off = await world();
    expect((await off.tool.call({}, { text: "조사를 시작했어요", purpose })).answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
    expect([purpose, purposes(off)]).toEqual([purpose, ["answer"]]);
  }
});

test("목적: 비밀이 있어 안내 글로 바뀐 시작 알림도 start로 나간다", async () => {
  const w = await world(undefined, scanText, true);
  const { answer } = await w.tool.call({}, { text: '시작했어요 {"refresh_token":"fakevalue1234"}', purpose: "start" });
  expect(answer).toMatchObject({ outcome: "ok", screened: "withheld" });
  expect(w.sent.filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { purpose: string }).purpose)).toEqual(["start"]);
});

test("지난 세션·남의 입력: 거절이고 장부 호출이 0이다. 세션 포트가 모르면 unknown이다", async () => {
  const variants: [(ctx: ReplyCallContext) => Partial<ReplySessionPort>, object][] = [
    [() => ({ liveSession: () => ({ known: true, value: { ...SESSION, generation: 4 } }) }), { outcome: "refused", reason: "session_retired" }],
    [() => ({ liveSession: () => ({ known: true, value: null }) }), { outcome: "refused", reason: "session_retired" }],
    [() => ({ processingInput: () => ({ known: true, value: id() }) }), { outcome: "refused", reason: "not_own_input" }],
    [() => ({ processingInput: () => ({ known: true, value: null }) }), { outcome: "refused", reason: "not_own_input" }],
    [() => ({ processingInput: () => ({ known: false }) }), { outcome: "unknown" }],
    [() => ({ liveSession: () => { throw new Error("세션"); } }), { outcome: "unknown" }],
  ];
  for (const [override, expected] of variants) {
    const w = await world((ctx) => ({
      context: () => ({ known: true, value: ctx }),
      liveSession: () => ({ known: true, value: SESSION }),
      processingInput: () => ({ known: true, value: ctx.inputJobId }),
      ...override(ctx),
    }));
    expect((await w.tool.call({}, { text: "답" })).answer).toMatchObject(expected);
    expect(w.calls).toEqual([]);
    expect(w.sent).toEqual([]);
  }
});

test("같은 호출 ID 두 번: 같은 job_id이고 답 글 출력은 한 번만 실린다. 같은 호출 ID에 다른 텍스트는 retry_conflict다", async () => {
  const w = await world();
  const first = await w.tool.call({}, { text: "답" });
  expect(first.answer).toMatchObject({ outcome: "ok", delivery: "confirmed" });
  // 거절 갈래의 "장부 호출 0" 단언이 뜻을 갖는 근거: 성공 길에서는 같은 세는 장치가 센다.
  expect(w.calls.length).toBeGreaterThan(0);
  w.respond.lookup = () => CONFIRMED;
  // 새 처리기로 먼저 부른다: 같은 job_id의 근거는 처리기의 기억이 아니라 장부의 등록(생산자 tool, 키 = 호출 ID)이다.
  const second = await w.make().call({}, { text: "답" });
  expect(second.answer).toEqual(first.answer);
  expect((await w.tool.call({}, { text: "답" })).answer).toEqual(first.answer);
  expect(w.replySends()).toBe(1);
  expect(w.sent.map((e) => e.header.action)).toEqual(["reply_candidate", "job_lookup", "job_lookup"]);
  expect((await w.tool.call({}, { text: "다른 답" })).answer).toMatchObject({ outcome: "refused", reason: "retry_conflict" });
  expect(w.replySends()).toBe(1);
});

// 현관이 받는 답 글 본문의 digest. 감독이 글을 바꾸지 않았음을 봉투만으로 견준다.
const contentDigest = (text: string) => createHash("sha256").update(JSON.stringify({ v: 1, text })).digest("hex");
const sentDigests = (w: Awaited<ReturnType<typeof world>>) => w.sent.filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { candidate_digest: string }).candidate_digest);

test("비밀 검사 없는 조립: 비밀 검사에만 걸리는 글은 글자 그대로 나가고 답의 꼴도 그대로다", async () => {
  for (const text of ["```ts\nconst token = await login();\n```", "password=fakevalue"]) {
    expect(scanText(text).verdict).toBe("masked");
    const w = await world();
    expect((await w.tool.call({}, { text })).answer).toEqual({ outcome: "ok", tool: "request_reply", job_id: expect.any(String) as unknown as string, delivery: "confirmed" });
    expect(sentDigests(w)).toEqual([contentDigest(text)]);
  }
});

test("봇이 막을 꼴: 비밀 검사가 없는 조립에서도 그 자리만 가려 나가고, 비밀 꼴이면 안내 글이 나간다", async () => {
  const text = `파드 주소는 10.0.12.34, 담당은 ${plants.EMAIL}, token = fakevalue1234`;
  const w = await world();
  expect((await w.tool.call({}, { text })).answer).toMatchObject({ outcome: "ok", delivery: "confirmed", screened: "masked" });
  expect(sentDigests(w)).toEqual([contentDigest("파드 주소는 [masked:private_ip], 담당은 [masked:email], token = fakevalue1234")]);

  const linked = await world(undefined, scanText);
  expect((await linked.tool.call({}, { text })).answer).toMatchObject({ outcome: "ok", screened: "masked" });
  expect(sentDigests(linked)).toEqual([contentDigest("파드 주소는 [masked:private_ip], 담당은 [masked:email], token = [masked:assignment]")]);

  // 비밀 꼴이 있으면 가리지 않고 안내 글이다. 비밀 검사는 값만 가리고 이름을 남기므로 앞에서 지나도 같다.
  for (const screen of [undefined, scanText]) {
    const secret = await world(undefined, screen);
    expect((await secret.tool.call({}, { text: '응답은 {"refresh_token":"fakevalue1234","scope":"read"} 이에요' })).answer).toMatchObject({ outcome: "ok", screened: "withheld" });
    expect(sentDigests(secret)).toEqual([contentDigest(REPLY_WITHHELD_NOTICE)]);
  }
});

test("비밀 검사: 평범한 답은 글자 그대로 나가고 답의 꼴도 그대로다", async () => {
  for (const text of [
    "답",
    "비밀번호는 설정 화면에서 바꿀 수 있어요. 토큰이 만료되면 다시 로그인하세요.",
    "`kubectl get secret web-tls -n web` 로 이름만 볼 수 있어요.\n\n- 첫째\n- 둘째 👍",
    "https://web.example.com:8443/path?q=1 을 열어 보세요. 커밋은 4f1c9a7be0d24c6f8a3b5d7e9f1a2b3c4d5e6f70 입니다.",
    "```ts\nconst answer = await ask(question);\n```",
    "가\u200d나다",
  ]) {
    const w = await world(undefined, scanText);
    const { answer } = await w.tool.call({}, { text });
    expect(answer).toEqual({ outcome: "ok", tool: "request_reply", job_id: expect.any(String) as unknown as string, delivery: "confirmed" });
    expect([text, sentDigests(w)]).toEqual([text, [contentDigest(text)]]);
  }
});

test("비밀 검사: 비밀은 그 자리만 가려 나가고, 가릴 자리를 짚지 못한 답은 사라지지 않고 안내 글로 나간다. 답은 무엇이 바뀌었는지 알린다", async () => {
  const masked = await world(undefined, scanText);
  expect((await masked.tool.call({}, { text: `토큰은 ${plants.GITHUB_TOKEN} 이에요` })).answer).toMatchObject({ outcome: "ok", delivery: "confirmed", screened: "masked" });
  expect(sentDigests(masked)).toEqual([contentDigest("토큰은 [masked:credential] 이에요")]);

  const split = (plants.GITHUB_TOKEN.match(/.{1,9}/g) ?? []).map((piece) => `"${piece}"`).join(" + ");
  const blocked = await world(undefined, scanText);
  const call = () => blocked.tool.call({}, { text: `이어 붙이면 돼요: ${split}` });
  const first = await call();
  expect(first.answer).toMatchObject({ outcome: "ok", delivery: "confirmed", screened: "withheld" });
  expect(sentDigests(blocked)).toEqual([contentDigest(REPLY_WITHHELD_NOTICE)]);
  // 같은 호출을 다시 불러도 같은 글이라 충돌이 아니다. 따라가는 루프가 다시 내는 글도 검사한 글이다.
  blocked.respond.lookup = () => CONFIRMED;
  expect((await call()).answer).toEqual(first.answer);
  expect(first.request?.text).toBe(REPLY_WITHHELD_NOTICE);

  const broken = await world(undefined, () => {
    throw new Error("검사");
  });
  expect((await broken.tool.call({}, { text: "답" })).answer).toMatchObject({ outcome: "ok", screened: "withheld" });
  expect(sentDigests(broken)).toEqual([contentDigest(REPLY_WITHHELD_NOTICE)]);
});

test("정지 중 계속(접수 닫힘, 세대 앎): 출력이 나가지 않고 루프는 쉼만 되풀이한다. 다시 열리면 루프가 같은 job_id로 낸다", async () => {
  const w = await world();
  w.gate.open = false;
  const result = await w.tool.call({}, { text: "답" });
  expect(result.answer).toEqual({ outcome: "unknown", tool: "request_reply" });
  expect(result.outcome).toMatchObject({ kind: "not_sent", reason: "intake_closed" });
  const recorded = (result.outcome as { attempt: { job: { job_id: string } } }).attempt.job.job_id;
  const steps: string[] = [];
  const out = await w.tool.follow(result, { pause: async (step, round) => (steps.push(step), round <= 3) });
  expect(out?.kind).toBe("paused_out");
  expect(steps).toEqual(["wait", "wait", "wait", "wait"]);
  expect(w.sent).toEqual([]);

  const end = await w.tool.follow(result, {
    pause: async () => {
      w.gate.open = true;
      return true;
    },
  });
  expect(end).toMatchObject({ kind: "done", last: { kind: "answered", attempt: { job: { job_id: recorded } } } });
  expect(w.replySends()).toBe(1);
});

test("follow: 내부 연산을 부르지 않은 결과(거절·모름)는 따라가지 않는다", async () => {
  const w = await world(() => CLOSED_REPLY_SESSION);
  const result = await w.tool.call({}, { text: "답" });
  expect(await w.tool.follow(result, { pause: async () => true })).toBeNull();
});

test("현관이 답 글을 확정 거절(confirmed, 결과 refused): 성공이 아니라 front_door_refused 거절이고, 같은 호출 ID로 다시 불러도 같다", async () => {
  const w = await world();
  const refused: JobStatus = { state: "confirmed", result: { outcome: "refused" } };
  w.respond.effect = () => refused;
  const first = await w.tool.call({}, { text: "답" });
  expect(first.answer).toEqual({ outcome: "refused", tool: "request_reply", reason: "front_door_refused", field: null });
  w.respond.lookup = () => refused;
  expect((await w.tool.call({}, { text: "답" })).answer).toEqual(first.answer);
  // 현관이 확정한 결과라 루프는 다시 내지 않는다.
  expect(await w.tool.follow(first, { pause: async () => true })).toMatchObject({ kind: "done" });
  expect(w.replySends()).toBe(1);
});

test("follow의 처음 걸음(첫 호출이 장부 모름): 세션이 바뀌었거나 정지·남의 입력이면 새로 등록하지 않고 멈춘다. 그대로면 같은 호출로 낸다", async () => {
  const variants: [string, (w: Awaited<ReturnType<typeof world>>) => void, object][] = [
    ["그대로", () => undefined, { kind: "done" }],
    ["세션 세대 바뀜", (w) => (w.live.session = { ...SESSION, generation: 4 }), { kind: "halted", reason: "session_retired" }],
    ["정지", (w) => (w.stop.value = () => ({ known: true, stopped: true })), { kind: "halted", reason: "stopped" }],
    ["정지 모름", (w) => (w.stop.value = () => ({ known: false })), { kind: "halted", reason: "stop_unknown" }],
    ["처리 중 입력 바뀜", (w) => (w.live.input = id()), { kind: "halted", reason: "not_own_input" }],
  ];
  for (const [name, change, expected] of variants) {
    const w = await world();
    w.fail.once = true;
    const first = await w.tool.call({}, { text: "답" });
    expect(first.answer).toEqual({ outcome: "unknown", tool: "request_reply" });
    expect(first.outcome).toEqual({ kind: "unknown", stage: "ledger" });
    change(w);
    const end = await w.tool.follow(first, { pause: async (_step, round) => round <= 3 });
    expect({ name, end }).toMatchObject({ name, end: expected });
    expect({ name, sends: w.replySends() }).toEqual({ name, sends: name === "그대로" ? 1 : 0 });
  }
});

// 등록한 글을 다시 읽지 못하는 동안의 순서. 세션의 일은 등록한 글을 막지 않고, 글을 닫는 일은 언제 와도 막는다.
type ToolWorld = Awaited<ReturnType<typeof world>>;
const jobsSent = (w: ToolWorld) => w.sent.filter((e) => e.header.action === "reply_candidate").map((e) => (e.body as { job_id: string }).job_id);
// 링크 없이 등록만 한 첫 호출. 그 뒤로 답 글 파일을 읽지 못한다.
async function registeredUnread(w: ToolWorld) {
  w.fail.away = true;
  const first = await w.tool.call({}, { text: "답" });
  expect(first.outcome).toMatchObject({ kind: "unanswered", cause: "no_link" });
  w.fail.away = false;
  w.fail.unreadable = true;
  return { first, jobId: (first.outcome as { attempt: { job: { job_id: string } } }).attempt.job.job_id };
}

test("등록한 글의 파일을 576초까지 읽지 못하고 그 세션이 600.5초에 끝나도, 639초의 다음 시도가 등록한 job_id로 한 번 낸다", async () => {
  const w = await world();
  const { first, jobId } = await registeredUnread(w);
  let at = 0;
  const rests: [number, boolean][] = [];
  const end = await w.tool.follow(first, {
    // 운영의 쉼(박자 1초 × 2의 거듭제곱, 64박자까지).
    pause: async (_step, round, fresh) => {
      at += Math.min(2 ** (round - 1), 64);
      rests.push([at, fresh]);
      w.time.now = NOW + at * 1_000;
      if (at >= 576) w.fail.unreadable = false;
      if (at >= 600.5) w.live.session = null;
      return round <= 20;
    },
  });
  expect({ end: end?.kind, sent: jobsSent(w), at }).toEqual({ end: "done", sent: [jobId], at: 639 });
  // 등록한 글은 처음 걸음을 기다린다고 알리지 않는다: 그 값을 보고 세션의 정지가 기다린다.
  expect(rests.filter(([, fresh]) => fresh)).toEqual([]);
});

test("등록한 글의 파일을 읽지 못하는 사이의 일: 세션이 끝나거나 다음 말로 넘어가도 한 번 나가고, 취소·잊음·만료·정지·풀기·실행 세대 바뀜 뒤에는 나가지 않는다", async () => {
  const forget = (w: ToolWorld, ref: string) => must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest(`forget ${ref}`), sourceRef: ref, now: w.time.now }));
  const halt = (w: ToolWorld, generation: number, stopped: boolean) => {
    must(w.ledger.applyStop({ generation, stopped, now: w.time.now }));
    w.gate.stop = generation;
    w.gate.open = !stopped;
    w.stop.value = () => ({ known: true, stopped });
  };
  const done = { kind: "done" };
  const closed = { kind: "halted", reason: "input_closed" };
  const moved = { kind: "halted", reason: "generation_changed" };
  // 넷째 걸음 앞에서 되돌리는 일이 있으면 마지막 칸이다.
  const cases: [string, (w: ToolWorld) => void, object, number, ((w: ToolWorld) => void)?][] = [
    ["일 없음", () => undefined, done, 1],
    ["세션이 끝남", (w) => (w.live.session = null), done, 1],
    ["다음 세션이 열림", (w) => (w.live.session = { id: "session-b", generation: 4 }), done, 1],
    ["그 세션이 다음 말을 받음", (w) => (w.live.input = id()), done, 1],
    ["정지를 읽지 못하다가 같은 세대로 읽힘", (w) => ((w.gate.stop = null), (w.stop.value = () => ({ known: false }))), done, 1, (w) => ((w.gate.stop = 0), (w.stop.value = () => ({ known: true, stopped: false })))],
    ["취소", (w) => must(w.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: w.ctx.inputJobId, now: w.time.now })), closed, 0],
    ["그 말을 잊음", (w) => forget(w, w.inputRef), closed, 0],
    ["만료", (w) => (w.time.now += HOUR), closed, 0],
    ["정지", (w) => halt(w, 1, true), moved, 0],
    ["정지한 뒤 풀림", (w) => (halt(w, 1, true), halt(w, 2, false)), moved, 0],
    ["실행 세대 바뀜", (w) => (w.fail.epoch = 1), moved, 0],
  ];
  const seen: unknown[] = [];
  for (const [name, change, , , back] of cases) {
    // 일이 생긴 뒤 바로 읽히는 순서와, 두 번 더 읽지 못한 뒤에 읽히는 순서.
    for (const unread of [0, 2]) {
      const w = await world();
      const { first, jobId } = await registeredUnread(w);
      const end = await w.tool.follow(first, {
        pause: async (_step, round) => {
          if (round === 2) change(w);
          if (round === 4) back?.(w);
          if (round === 2 + unread) w.fail.unreadable = false;
          return round <= 8;
        },
      });
      seen.push([name, unread, end?.kind === "halted" ? end : { kind: end?.kind }, w.sent.map((e) => [e.header.action, (e.body as { job_id: string }).job_id === jobId])]);
    }
  }
  expect(seen).toEqual(cases.flatMap(([name, , end, sends]) => [0, 2].map((unread) => [name, unread, end, sends === 0 ? [] : [["job_lookup", true], ["reply_candidate", true]]])));
});

test("등록한 글의 파일을 읽지 못하는 사이 같은 세션의 다른 말을 잊으면, 세션이 끝난 뒤에도 그 글은 나가지 않는다", async () => {
  const w = await world();
  const other = { jobId: id(), ref: `source-store/${id()}` };
  must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: other.jobId, requestDigest: digest("other"), stopGeneration: 0, source: "admin", sourceRef: { ref: other.ref, digest: digest("other source"), expiresAt: NOW + HOUR }, now: NOW }));
  must(w.ledger.setProcessedSeq({ sessionId: beginSession(w.ledger).sessionId, processedSeq: 2 }));
  const { first } = await registeredUnread(w);
  const end = await w.tool.follow(first, {
    pause: async (_step, round) => {
      if (round === 2) {
        must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget other"), sourceRef: other.ref, now: NOW }));
        w.live.session = null;
        w.fail.unreadable = false;
      }
      return round <= 8;
    },
  });
  expect([end, w.replySends()]).toEqual([{ kind: "halted", reason: "input_closed" }, 0]);
});

test("등록한 글을 이어 묻다가 잊음을 읽지 못하면 내지 않고 기다린다. 읽히면 잊은 말이 있을 때 거두고 없을 때 한 번 낸다", async () => {
  // 다음 걸음이 처음 걸음(파일을 읽지 못한 뒤)일 때와 조회(현관 연결만 없던 뒤)일 때.
  const cases = [
    [true, false, { kind: "paused_out" }, 0],
    [true, true, { kind: "halted", reason: "input_closed" }, 0],
    [false, true, { kind: "done" }, 1],
  ] as const;
  for (const [step, forgotten, heals, expected, sends] of (["fresh", "lookup"] as const).flatMap((step) => cases.map((row) => [step, ...row] as const))) {
    const w = await world();
    const other = { jobId: id(), ref: `source-store/${id()}` };
    must(w.ledger.applyFrontDoorInput({ sender: "front-door", jobId: other.jobId, requestDigest: digest("other"), stopGeneration: 0, source: "admin", sourceRef: { ref: other.ref, digest: digest("other source"), expiresAt: NOW + HOUR }, now: NOW }));
    must(w.ledger.setProcessedSeq({ sessionId: beginSession(w.ledger).sessionId, processedSeq: 2 }));
    const { first } = await registeredUnread(w);
    if (step === "lookup") w.fail.unreadable = false;
    const steps: string[] = [];
    const end = await w.tool.follow(first, {
      pause: async (taken, round) => {
        steps.push(taken);
        if (round === (step === "fresh" ? 2 : 1)) {
          if (forgotten) must(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("forget other"), sourceRef: other.ref, now: NOW }));
          w.live.session = null;
          w.fail.unreadable = false;
          w.fail.forget = true;
        }
        if (round === 5 && heals) {
          expect(w.sent).toEqual([]);
          w.fail.forget = false;
        }
        return round <= 8;
      },
    });
    expect({ step, forgotten, heals, end, sends: w.replySends() }).toMatchObject({ step, forgotten, heals, end: expected, sends });
    expect(steps[step === "fresh" ? 1 : 0]).toBe(step === "fresh" ? "wait" : "lookup");
  }
});

test("등록하지 못한 글은 세션이 끝나면 나가지 않는다. 다시 내다가 등록한 뒤에는 세션이 끝나도 한 번 나간다", async () => {
  for (const [when, how, kind, expected, sends] of [
    ["등록 전", "once", "unknown", { kind: "halted", reason: "session_retired" }, 0],
    ["등록 전", "refuse", "not_recorded", { kind: "halted", reason: "session_retired" }, 0],
    ["등록 뒤", "once", "unknown", { kind: "done" }, 1],
    ["등록 뒤", "refuse", "not_recorded", { kind: "done" }, 1],
  ] as const) {
    const w = await world();
    w.fail[how] = true;
    const first = await w.tool.call({}, { text: "답" });
    expect(first.outcome?.kind).toBe(kind);
    w.fail[how] = false;
    const rests: boolean[] = [];
    const end = await w.tool.follow(first, {
      pause: async (_step, round, fresh) => {
        rests.push(fresh);
        w.fail.away = round === 1;
        if (round === 1 && when === "등록 전") w.live.session = null;
        if (round === 2) w.fail.unreadable = true;
        if (round === 3) w.live.session = null;
        if (round === 4) w.fail.unreadable = false;
        return round <= 8;
      },
    });
    expect({ when, how, end, sends: w.replySends() }).toMatchObject({ when, how, end: expected, sends });
    expect({ when, how, rests }).toEqual({ when, how, rests: when === "등록 전" ? [true] : [true, false, false, false] });
  }
});

test("읽기 실패가 없으면 현관에 가는 봉투의 수와 차례는 등록한 글의 확정을 볼 때까지 묻기뿐이고, 현관이 모를 때만 같은 글을 한 번 더 낸다", async () => {
  const w = await world();
  w.respond.effect = () => ({ state: "pending" });
  const answers: JobStatus[] = [{ state: "pending" }, { state: "unknown" }, CONFIRMED];
  w.respond.lookup = () => answers.shift()!;
  const first = await w.tool.call({}, { text: "답" });
  const end = await w.tool.follow(first, { pause: async (_step, round) => round <= 8 });
  expect(end?.kind).toBe("done");
  expect(w.sent.map((e) => e.header.action)).toEqual(["reply_candidate", "job_lookup", "job_lookup", "reply_candidate", "job_lookup"]);
  expect(new Set(jobsSent(w)).size).toBe(1);
});

// follow의 처음 걸음에서 다시 거치는 admit의 두 갈래(reply-tool.ts의 fresh): 세션 포트가 모르면 끝내지 않고 기다렸다가 다시 보고,
// 다시 읽은 문맥이 첫 요청의 입력·호출 ID가 아니면 감독 쪽 결함이라 새로 등록하지 않고 끝낸다.
test("follow의 처음 걸음: 세션 포트 모름은 halt가 아니라 기다림(다시 봄)이고, 다시 읽은 문맥이 요청과 다르면 context_invalid로 끝난다", async () => {
  // 모름 → 기다림: 첫 쉼 뒤 포트가 돌아오면 같은 호출로 낸다.
  const w = await world();
  w.fail.once = true;
  const first = await w.tool.call({}, { text: "답" });
  expect(first.outcome).toEqual({ kind: "unknown", stage: "ledger" });
  let liveAnswers = 0;
  const unknownOnce = { on: true };
  const steps: string[] = [];
  const tool = createRequestReply({
    session: {
      context: () => ({ known: true, value: w.ctx }),
      liveSession: () => {
        liveAnswers += 1;
        if (unknownOnce.on) {
          unknownOnce.on = false;
          return { known: false };
        }
        return { known: true, value: SESSION };
      },
      processingInput: () => ({ known: true, value: w.ctx.inputJobId }),
    },
    stop: () => ({ known: true, stopped: false }),
    replies: { ledger: w.ledger, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend: makeBackendFor() },
  });
  const end = await tool.follow(first, { pause: async (_step, round) => round <= 3, observe: (note) => void (note.kind === "step" && steps.push(`${note.step}:${note.outcome}:${note.reason}`)) });
  // 첫 걸음은 unknown(장부) → wait. 다시 본 admit이 세션 모름이면 unknown(session) → wait(halt가 아님). 그다음 admit이 지나 내부 연산으로 간다.
  expect(steps.slice(0, 2)).toEqual(["wait:unknown:ledger", "wait:unknown:session"]);
  expect(liveAnswers).toBeGreaterThanOrEqual(2);
  expect(end).not.toMatchObject({ kind: "halted" });

  // 문맥 바뀜 → context_invalid: 다시 읽은 문맥의 입력이나 호출 ID가 첫 요청과 다르면 끝낸다.
  for (const change of [(c: ReplyCallContext) => ({ ...c, inputJobId: id() }), (c: ReplyCallContext) => ({ ...c, callId: id() })]) {
    const v = await world();
    v.fail.once = true;
    const once = await v.tool.call({}, { text: "답" });
    expect(once.outcome).toEqual({ kind: "unknown", stage: "ledger" });
    const changed = change(v.ctx);
    v.live.input = changed.inputJobId;
    const moved = createRequestReply({
      session: { context: () => ({ known: true, value: changed }), liveSession: () => ({ known: true, value: SESSION }), processingInput: () => ({ known: true, value: changed.inputJobId }) },
      stop: () => ({ known: true, stopped: false }),
      replies: { ledger: v.ledger, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => undefined, now: () => NOW, random: { bytes: (n) => new Uint8Array(randomBytes(n)) }, backend: makeBackendFor() },
    });
    expect(await moved.follow(once, { pause: async (_step, round) => round <= 3 })).toEqual({ kind: "halted", reason: "context_invalid" });
    expect(v.replySends()).toBe(0);
  }
});

function makeBackendFor() {
  const made = createFileResultBackend({ dir: tempDir(), maxRecordBytes: 64 * 1024 });
  if (made.status !== "ok") throw new Error("backend");
  return made.backend;
}
