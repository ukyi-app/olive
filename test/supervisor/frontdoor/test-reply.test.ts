// 시험 고정 답의 처리 루프(frontdoor/test-reply.ts): 실제 장부 + 실제 파일 백엔드 + 흉내 낸 링크로, 낼 수 없는 조건마다 내부 연산 호출·
// 파일·싣기·묻기가 모두 0인지, 낼 수 있을 때 표식의 job_id로만 내는지 본다. ID·digest·시각은 이 시험이 지어낸 값이다.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { HandshakeState, JobRef, JobStatus, LookupOutcome } from "../../../src/contract/v2/index.ts";
import type { FrontDoorInputSubmitInput, Ledger } from "../../../src/ledger/index.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { BACKOFF_MAX_BEATS, createTestReply, ROUND_MAX, TEST_REPLY_TEXT, type TestReplyNote, testReplyMarks } from "../../../src/supervisor/frontdoor/test-reply.ts";
import { replyContent } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { storeReply } from "../../../src/supervisor/scheduler/result-store.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { digest, id, must, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";

const HOUR = 3_600_000;
const random = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };

// 흉내 낸 링크. 싣기·묻기를 세고, 정해 둔 답을 준다. lost면 싣기·묻기 모두 답을 잃는다(끊김).
function fakeLink(over: { handshake?: HandshakeState; answer?: JobStatus; lookup?: JobStatus; lost?: boolean } = {}) {
  const sent: { job: JobRef; body: unknown }[] = [];
  const looked: JobRef[] = [];
  const answer = over.answer ?? { state: "confirmed", result: { outcome: "posted" } };
  const lost: LookupOutcome = { answered: false, cause: "disconnected" };
  const link = {
    handshake: (): HandshakeState => over.handshake ?? "agreed",
    async sendOutput(job: JobRef, body: unknown): Promise<LookupOutcome> {
      sent.push({ job: { ...job }, body });
      return over.lost ? lost : { answered: true, status: answer };
    },
    async lookupJob(job: JobRef): Promise<LookupOutcome> {
      looked.push({ ...job });
      return over.lost ? lost : { answered: true, status: over.lookup ?? answer };
    },
  };
  return { link: link as unknown as FrontDoorLink, sent, looked };
}

const files = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;

const submit = (over: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput => {
  const jobId = id();
  return {
    sender: "front-door",
    jobId,
    requestDigest: digest(`input_submit ${jobId}`),
    stopGeneration: 0,
    source: "admin",
    sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${jobId}`), expiresAt: NOW + HOUR },
    now: NOW,
    ...over,
  };
};

// 장부·결과 폴더 하나. 루프는 여러 번 만들 수 있다(새 루프 = 재시작한 감독). 내부 연산이 장부를 처음 읽는 자리
// (frontDoorReplyCandidate)를 세어 "부르지 않음"을 본다.
function rig() {
  let wall = NOW;
  const ledger = ready(open(tempPath(), { clock: () => wall }));
  const dir = join(realpathSync(tempDir()), "results");
  mkdirSync(dir);
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("결과 폴더");
  const backend = made.backend;
  let answerCalls = 0;
  const counted = new Proxy(ledger, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "frontDoorReplyCandidate") answerCalls += 1;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Ledger;
  const mark = testReplyMarks(random);
  const input = (over: Partial<FrontDoorInputSubmitInput> = {}) => {
    const s = submit(over);
    const given = mark(s.source);
    expect(must(ledger.applyFrontDoorInput({ ...s, ...(given !== null ? { testReplyMark: given } : {}) })).job.outcome).toBe("queued");
    return s;
  };
  // 루프를 만들어 한 바퀴를 돌고 끝낸다. 주기 타이머는 쓰지 않고 kick의 0ms 타이머만 손으로 부른다.
  const round = async (link: FrontDoorLink | undefined, gate: { intakeOpen?: () => boolean; stopGeneration?: () => number | null } = {}, expected = 0) => {
    const notes: TestReplyNote[] = [];
    let reached: (() => void) | null = null;
    const pending: (() => void)[] = [];
    const loop = createTestReply({
      ledger: counted,
      backend,
      gate: { intakeOpen: gate.intakeOpen ?? (() => true), stopGeneration: gate.stopGeneration ?? (() => 0) },
      current: () => link,
      now: () => wall,
      random,
      everyMs: 1_000_000,
      setTimer: (ms, fire) => {
        if (ms === 0) pending.push(fire);
        return () => {};
      },
      observe: (note) => {
        notes.push(note);
        if (notes.length >= expected) reached?.();
      },
    });
    loop.kick();
    for (const fire of pending.splice(0)) fire();
    // 기대한 수의 기록이 나올 때까지 기록 자체를 기다리고(벽시계 상한 없음, 오지 않으면 시험 기한에서 실패) 멈춘다. 바퀴는 표식마다
    // 재확인과 내부 연산 호출을 동기로 시작하고 stop은 도는 바퀴의 끝을 기다리므로, 기대보다 많이 부른 호출도 멈추기 전에 기록·세기에 든다.
    // 멈춤은 그 뒤의 표식을 더 부르지 않는다.
    if (notes.length < expected) await new Promise<void>((resolve) => (reached = resolve));
    await loop.stop();
    return notes;
  };
  return { ledger, dir, backend, input, round, answers: () => answerCalls, setWall: (t: number) => (wall = t) };
}

test("표식 배정은 admin 출처에만 job_id 하나를 주고, 난수를 얻지 못하면 던진다", () => {
  const mark = testReplyMarks({ bytes: (n) => new Uint8Array(n).fill(7) });
  expect(mark("alert")).toBeNull();
  expect(mark("admin")?.replyJobId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(() => testReplyMarks({ bytes: () => new Uint8Array(3) })("admin")).toThrow("random_unavailable");
  expect(TEST_REPLY_TEXT).toBe("시험 답입니다.");
});

test("낼 수 있으면 표식의 job_id·두 세대로 고정 문구 하나를 낸다. 현관이 확정한 표식은 그 프로세스에서 다시 보지 않는다", async () => {
  const front = fakeLink();
  const r = rig();
  const s = r.input();
  const read = r.ledger.frontDoorTestReplyMarks({ sender: "front-door" });
  const marks = read.known ? read.value : [];
  expect(marks.length).toBe(1);
  expect(await r.round(front.link, {}, 1)).toEqual([{ kind: "called", outcome: "answered", reason: "confirmed" }]);
  expect(front.sent.length).toBe(1);
  expect(front.sent[0]?.job.job_id).toBe(marks[0]?.replyJobId);
  expect(front.sent[0]?.body).toMatchObject({ input_job_id: s.jobId, purpose: "answer", stop_generation: 0, execution_generation: 1 });
  expect(files(r.dir)).toBe(1);
});

test("낼 수 없는 조건(링크 없음, 정책 어긋남, 인사 전, 접수 닫힘, 정지 세대 모름, 취소, 만료, alert 입력)에서는 내부 연산을 부르지 않고 파일·싣기·묻기가 0이다", async () => {
  const cases: [string, (r: ReturnType<typeof rig>, s: FrontDoorInputSubmitInput, front: ReturnType<typeof fakeLink>) => Promise<unknown>][] = [
    ["no_link", (r) => r.round(undefined)],
    // 인사가 정책 어긋남이거나 아직 없는 링크. 세는 것은 같은 가짜(f)의 싣기·묻기다.
    ["policy_mismatch", (r, _s, f) => r.round({ ...f.link, handshake: (): HandshakeState => "policy_mismatch" })],
    ["handshake_none", (r, _s, f) => r.round({ ...f.link, handshake: (): HandshakeState => "none" })],
    ["intake_closed", (r, _s, f) => r.round(f.link, { intakeOpen: () => false })],
    ["stop_unknown", (r, _s, f) => r.round(f.link, { stopGeneration: () => null })],
    [
      "cancelled",
      (r, s, f) => {
        must(r.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("c"), inputJobId: s.jobId, now: NOW }));
        return r.round(f.link);
      },
    ],
    [
      "expired",
      (r, _s, f) => {
        r.setWall(NOW + HOUR);
        return r.round(f.link);
      },
    ],
  ];
  for (const [label, act] of cases) {
    const r = rig();
    const front = fakeLink();
    const s = r.input();
    await act(r, s, front);
    expect([label, r.answers(), files(r.dir), front.sent.length, front.looked.length]).toEqual([label, 0, 0, 0, 0]);
  }
  const alert = rig();
  const front = fakeLink();
  alert.input({ source: "alert" });
  expect(await alert.round(front.link)).toEqual([]);
  expect([alert.answers(), files(alert.dir), front.sent.length]).toEqual([0, 0, 0]);
});

test("실행 직전 재확인: 정지·풀기로 세대가 바뀐 표식은 내부 연산을 부르지 않고 이 프로세스에서 다시 보지 않는다", async () => {
  const r = rig();
  const front = fakeLink();
  r.input();
  expect(await r.round(front.link, { stopGeneration: () => 1 }, 1)).toEqual([{ kind: "skipped", reason: "generation_changed" }]);
  expect([r.answers(), files(r.dir), front.sent.length]).toEqual([0, 0, 0]);
});

test("현관이 받았지만 확정 전(pending)이면 재시작한 루프는 같은 job_id로 묻기만 한다. 한 바퀴에 부르는 표식은 ROUND_MAX개까지다", async () => {
  const r = rig();
  const front = fakeLink({ answer: { state: "pending" } });
  for (let i = 0; i < ROUND_MAX + 2; i += 1) r.input();
  await r.round(front.link, {}, ROUND_MAX);
  expect(front.sent.length).toBe(ROUND_MAX);
  expect(files(r.dir)).toBe(ROUND_MAX);
  const firstIds = front.sent.map((e) => e.job.job_id);
  const again = fakeLink({ answer: { state: "pending" } });
  await r.round(again.link, {}, ROUND_MAX);
  // 앞 바퀴의 넷은 같은 job_id로 묻기만 하고, 새로 낸 것은 남은 표식뿐이다(바퀴 상한 안에서).
  expect(again.looked.map((j) => j.job_id)).toEqual(firstIds);
  expect(again.sent.length).toBe(0);
  expect(files(r.dir)).toBe(ROUND_MAX);
});

test("최초 저장 뒤·등록 전 중단: 남은 같은 자리의 파일을 그대로 쓰고(새 파일 없음) 표식의 job_id로 한 번 낸다", async () => {
  const r = rig();
  const s = r.input();
  const read = r.ledger.frontDoorTestReplyMarks({ sender: "front-door" });
  const mark = read.known ? read.value[0] : undefined;
  if (mark === undefined) throw new Error("표식 없음");
  const body = replyContent(TEST_REPLY_TEXT) as Uint8Array;
  const stored = storeReply(r.backend, { outputJobId: mark.replyJobId, inputJobId: s.jobId, digest: createHash("sha256").update(body).digest("hex"), body, now: NOW, expiresAt: NOW + HOUR });
  expect(stored).toMatchObject({ status: "stored", created: true });
  const front = fakeLink();
  expect(await r.round(front.link, {}, 1)).toEqual([{ kind: "called", outcome: "answered", reason: "confirmed" }]);
  expect([files(r.dir), front.sent.length, front.sent[0]?.job.job_id]).toEqual([1, 1, mark.replyJobId]);
});

test("등록 뒤 답을 잃은 중단(끊김): 재시작한 루프는 같은 job_id로 묻고, 현관이 모르면 같은 본문을 다시 싣는다. 파일·낸 출력은 하나 그대로다", async () => {
  const r = rig();
  r.input();
  const first = fakeLink({ lost: true });
  expect(await r.round(first.link, {}, 1)).toEqual([{ kind: "called", outcome: "unanswered", reason: "disconnected" }]);
  expect(first.sent.length).toBe(1);
  const second = fakeLink({ lookup: { state: "unknown" } });
  await r.round(second.link, {}, 1);
  expect(second.looked.map((j) => j.job_id)).toEqual([first.sent[0]?.job.job_id]);
  expect(second.sent.map((e) => e.job.job_id)).toEqual([first.sent[0]?.job.job_id]);
  expect(second.sent[0]?.body).toEqual(first.sent[0]?.body);
  expect(files(r.dir)).toBe(1);
});

test("허용을 끈 동안 남은 표식은 읽히지 않을 뿐이다: 입력 원문 만료 전에 같은 세대로 다시 켠 감독(새 루프)은 그 표식을 이어 출력 하나를 낸다", async () => {
  const r = rig();
  const s = r.input();
  // 허용 꺼짐 기간에는 루프가 없다. 30분 뒤(원문 만료 1시간 전) 다시 켠다.
  r.setWall(NOW + 30 * 60_000);
  const front = fakeLink();
  expect(await r.round(front.link, {}, 1)).toEqual([{ kind: "called", outcome: "answered", reason: "confirmed" }]);
  expect(front.sent.length).toBe(1);
  expect(front.sent[0]?.body).toMatchObject({ input_job_id: s.jobId });
});

// 답을 바꿀 수 있는 흉내 링크. 싣기와 묻기가 같은 답을 준다.
function switchable() {
  const state: { reply: LookupOutcome } = { reply: { answered: true, status: { state: "pending" } } };
  const sent: JobRef[] = [];
  const looked: JobRef[] = [];
  const link = {
    handshake: () => "agreed",
    async sendOutput(job: JobRef): Promise<LookupOutcome> {
      sent.push({ ...job });
      return state.reply;
    },
    async lookupJob(job: JobRef): Promise<LookupOutcome> {
      looked.push({ ...job });
      return state.reply;
    },
  };
  return { link: link as unknown as FrontDoorLink, state, sent, looked };
}

// 주기 박자를 손으로 부르는 루프. 내부 연산을 부른 박자 번호를 모은다(kick의 0ms 타이머는 따로 쥔다).
function ticking(r: ReturnType<typeof rig>, link: FrontDoorLink) {
  const timers: (() => void)[] = [];
  const kicks: (() => void)[] = [];
  const calls: number[] = [];
  let at = 0;
  const loop = createTestReply({
    ledger: r.ledger,
    backend: r.backend,
    gate: { intakeOpen: () => true, stopGeneration: () => 0 },
    current: () => link,
    now: () => NOW,
    random,
    everyMs: 1_000,
    setTimer: (ms, fire) => {
      (ms === 0 ? kicks : timers).push(fire);
      return () => {};
    },
    observe: (note) => {
      if (note.kind === "called") calls.push(at);
    },
  });
  loop.start();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1));
  const tick = async (to: number) => {
    while (at < to) {
      const fire = timers.shift();
      if (fire === undefined) throw new Error("박자 타이머 없음");
      at += 1;
      fire();
      await settle();
    }
  };
  const kick = async () => {
    loop.kick();
    for (const fire of kicks.splice(0)) fire();
    await settle();
  };
  return { loop, calls, tick, kick };
}

test("물러남: 현관이 확정하지 않으면(pending) 같은 job_id의 조회·기록이 1, 2, 4, … 박자 간격으로 줄고, 결과 갈래가 바뀌면(답 없음) 1박자부터 다시 세며, 확정되면 멈춘다. 입력 직후의 kick은 앞당기지 않는다", async () => {
  const r = rig();
  r.input();
  const front = switchable();
  const t = ticking(r, front.link);
  await t.tick(10);
  expect(t.calls).toEqual([1, 2, 4, 8]);
  await t.kick();
  expect(t.calls).toEqual([1, 2, 4, 8]);
  front.state.reply = { answered: false, cause: "disconnected" };
  await t.tick(20);
  expect(t.calls).toEqual([1, 2, 4, 8, 16, 17, 19]);
  front.state.reply = { answered: true, status: { state: "confirmed", result: { outcome: "posted" } } };
  await t.tick(40);
  expect(t.calls).toEqual([1, 2, 4, 8, 16, 17, 19, 23]);
  await t.loop.stop();
  expect(front.sent.length).toBe(1);
  expect(front.looked.length).toBe(7);
  expect(new Set([...front.sent, ...front.looked].map((j) => j.job_id)).size).toBe(1);
  expect(files(r.dir)).toBe(1);
});

test("물러남의 상한은 BACKOFF_MAX_BEATS 박자이고, 재시작한 루프의 첫 조회는 첫 박자에 바로 한다", async () => {
  expect(BACKOFF_MAX_BEATS).toBe(64);
  const r = rig();
  r.input();
  const front = switchable();
  const t = ticking(r, front.link);
  await t.tick(300);
  await t.loop.stop();
  expect(t.calls).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 192, 256]);
  const restarted = ticking(r, front.link);
  await restarted.tick(1);
  await restarted.loop.stop();
  expect(restarted.calls).toEqual([1]);
  expect([front.sent.length, front.looked.length]).toEqual([1, 10]);
});
