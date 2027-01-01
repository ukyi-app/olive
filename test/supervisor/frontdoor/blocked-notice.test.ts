// 쓸 계정이 없는 동안과 세션이 바뀐 뒤의 고정 안내(frontdoor/blocked-notice.ts): 실제 장부, 실제 파일 보관소, 실제 세션 박자에 흉내 낸 링크를 붙여, 어느 말에 글이 몇 개
// 나가고 어느 말이 대기에 남는지 본다. 고르기의 답은 시험이 준다(실제 고르기를 지나는 길은 ../runtime/boot-test-reply-loopback.test.ts). ID와 시각은 지어낸 값이다.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ERASE_CONFIRM_DIGEST, type HandshakeState, type JobRef, type JobStatus, type LookupOutcome } from "../../../src/contract/v2/index.ts";
import type { FrontDoorInputSubmitInput, Ledger } from "../../../src/ledger/index.ts";
import { WAITING_NOTICES } from "../../../src/session/input.ts";
import { ACCOUNT_WAITS, type AccountHold, type AccountRef } from "../../../src/supervisor/accounts/fixed.ts";
import { type SessionLoopPorts, sessionTick } from "../../../src/supervisor/dispatch/session-loop.ts";
import { type BlockedNoticeNote, createBlockedNotice, INTERRUPTED_HEAD, INTERRUPTED_WITHIN_MS, interruptedText, NOTICE_BACKOFF_MAX_BEATS, NOTICE_MAX, noticeText } from "../../../src/supervisor/frontdoor/blocked-notice.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { maskForPublic } from "../../../src/supervisor/frontdoor/public-check.ts";
import { createFrontDoorOutputs } from "../../../src/supervisor/frontdoor/outputs.ts";
import { createReplyCandidates, ledgerReplyClosures, replyContent, type ReplyPurpose } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { REPLY_WITHHELD_NOTICE } from "../../../src/supervisor/frontdoor/reply-tool.ts";
import { createTestReply, TEST_REPLY_TEXT, type TestReplyNote } from "../../../src/supervisor/frontdoor/test-reply.ts";
import { createEraseWiring } from "../../../src/supervisor/runtime/erase-tool-wiring.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { sweepReplies } from "../../../src/supervisor/scheduler/result-store.ts";
import { beginSession, digest, from, id, must, NOW, open, ready, sendOutput, SESSION_EXECUTOR, tempDir, tempPath } from "../../ledger/helpers.ts";
import { FIXED_NOTICES } from "../../session/notices.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// 2027-01-15 17:00 Asia/Seoul.
const LIMITED: AccountHold = { reason: "all_blocked", opensAt: NOW + 41 * MINUTE };
const LIMITED_TEXT = "지금은 답할 수 없어요. 모델 사용이 제한돼 있어요. 17:41쯤 풀려요. 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.";
const POSTED: JobStatus = { state: "confirmed", result: { outcome: "posted" } };
const sha = (text: string) => createHash("sha256").update(replyContent(text)!).digest("hex");
interface Sent {
  readonly job_id: string;
  readonly input_job_id: string;
  readonly candidate_digest: string;
}

// 흉내 낸 현관. 상태를 바꿔 가며 쓴다. status가 null이면 답을 잃는다. 묻기는 받은 적 없는 작업이면 unknown이다.
function front() {
  const state = { handshake: "agreed" as HandshakeState, status: POSTED as JobStatus | null, hold: null as Promise<void> | null, known: true };
  const sent: Sent[] = [];
  const looked: string[] = [];
  const answer = async (status: JobStatus): Promise<LookupOutcome> => {
    await state.hold;
    return state.status === null ? { answered: false, cause: "disconnected" } : { answered: true, status };
  };
  const link = {
    handshake: () => state.handshake,
    sendOutput: (_job: JobRef, body: unknown) => (sent.push(body as Sent), answer(state.status ?? POSTED)),
    lookupJob: (job: JobRef) => (looked.push(job.job_id), answer(state.known ? (state.status ?? POSTED) : { state: "unknown" })),
  } as unknown as FrontDoorLink;
  return { state, sent, looked, link };
}

// 감독 하나. 같은 path와 dir로 다시 만들면 다시 뜬 감독이다.
function supervisor(f: ReturnType<typeof front>, path = tempPath(), results?: string, at: (point: string) => void = () => {}) {
  // floor가 null이면 하한이 지금 시각과 같다.
  const time = { at: NOW, floor: null as number | null };
  const gate = { open: true, stop: 0 as number | null };
  const picked = { answer: LIMITED as AccountHold | AccountRef };
  const ledger = ready(open(path, { clock: () => time.at, faults: { at } }));
  const dir = results ?? join(realpathSync(tempDir()), "results");
  if (results === undefined) mkdirSync(dir);
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  const { backend } = made;
  const notes: BlockedNoticeNote[] = [];
  const random = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const intake = { intakeOpen: () => gate.open, stopGeneration: () => gate.stop };
  const notices = createBlockedNotice({ ledger, backend, gate: intake, current: () => f.link, now: () => time.at, random, floor: () => time.floor ?? time.at, observe: (note) => notes.push(note) });
  // 실행기는 끊겨 있다.
  const ports: SessionLoopPorts = {
    ledger,
    intake,
    connections: { candidates: () => ({ known: true, value: [] }) },
    credentials: { reference: async () => ({ known: false }) },
    random,
    signer: { seal: () => { throw new Error("봉하지 않는다"); } },
    sink: { send: async () => "no_connection" },
    unsettled: () => [],
    blocked: notices.notice,
  };
  const policy = { executorId: SESSION_EXECUTOR, account: { account: "acct-a", method: "subscription" }, selectAccount: () => picked.answer, policyRevision: "policy-1", deadlineMs: MINUTE } as const;
  // 박자 하나. 보내기와 답까지 흘러가게 한다.
  const beat = async (times = 1) => {
    let last: unknown;
    for (let i = 0; i < times; i += 1) {
      last = await sessionTick(ports, policy, time.at);
      notices.beat();
      await new Promise((resolve) => setImmediate(resolve));
    }
    return last;
  };
  const pending = () => {
    const read = ledger.queueView();
    if (!read.known) throw new Error("대기열");
    return read.value.inputs.pending.map((row) => row.requestId);
  };
  return { ledger, backend, path, dir, time, gate, picked, notes, notices, beat, pending, intake, random };
}

function say(ledger: Ledger, over: Partial<FrontDoorInputSubmitInput> = {}): FrontDoorInputSubmitInput {
  const jobId = id();
  const input = { sender: "front-door", jobId, requestDigest: digest(`input ${jobId}`), stopGeneration: 0, source: "admin", sourceRef: { ref: `source-store/${id()}`, digest: digest(`source ${jobId}`), expiresAt: NOW + 24 * HOUR }, now: NOW, ...over } as FrontDoorInputSubmitInput;
  expect(must(ledger.applyFrontDoorInput(input)).job.outcome).toBe("queued");
  return input;
}
const forget = (ledger: Ledger, sourceRef: string) => must(ledger.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest(`forget ${sourceRef}`), sourceRef, now: NOW }));
const toWhom = (f: ReturnType<typeof front>) => f.sent.map((body) => body.input_job_id);
const files = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());

describe("글", () => {
  const PUT_OFF = "이 말은 처리하지 않았으니 나중에 다시 보내 주세요.";
  const HEAD = "지금은 답할 수 없어요.";
  const CAPPED = "모델 계정을 바꾼 지 얼마 안 돼 아직 다시 바꾸지 않아요.";
  const cases: [string, AccountHold, string][] = [
    ["시각을 아는 한도", LIMITED, LIMITED_TEXT],
    ["시각을 모르는 한도", { reason: "all_blocked", opensAt: null }, WAITING_NOTICES.limit],
    ["모두 잠김", { reason: "all_blocked", opensAt: null, locked: true }, WAITING_NOTICES.login],
    ["거절", { reason: "account_waiting", opensAt: null }, WAITING_NOTICES.account],
    ["상한", { reason: "account_switch_capped", opensAt: NOW + 20 * MINUTE }, `${HEAD} ${CAPPED} 17:20부터 다시 바꿀 수 있어요. ${PUT_OFF}`],
    ["내일", { reason: "all_blocked", opensAt: NOW + 7 * HOUR }, `${HEAD} 모델 사용이 제한돼 있어요. 1월 16일 00:00쯤 풀려요. ${PUT_OFF}`],
    ["분 아래는 올린다", { reason: "account_switch_capped", opensAt: NOW + 20 * MINUTE + 1 }, `${HEAD} ${CAPPED} 17:21부터 다시 바꿀 수 있어요. ${PUT_OFF}`],
  ];

  test("까닭마다 정한 글이고, 시각은 받은 때만 넣으며, 오늘이 아니면 날짜를 붙인다. 시각 없는 글은 세션의 글과 글자까지 같고 공개 검사가 바꾸지 않는다", () => {
    for (const [name, hold, text] of cases) {
      expect([name, noticeText(hold, NOW)]).toEqual([name, text]);
      expect(maskForPublic(text)).toBe(text);
    }
  });

  test("그 밖의 까닭에는 글이 없다", () => {
    const spoken = ["all_blocked", "account_waiting", "account_switch_capped"];
    for (const reason of ACCOUNT_WAITS) expect([reason, noticeText({ reason, opensAt: null }, NOW) !== null]).toEqual([reason, spoken.includes(reason)]);
  });
});

describe("말 하나에 글 하나", () => {
  test("실행기가 끊겨 있어도 까닭 셋마다 기다리는 말에 글이 하나 나가고 그 말은 대기에서 빠진다", async () => {
    for (const hold of [LIMITED, { reason: "account_waiting", opensAt: null }, { reason: "account_switch_capped", opensAt: NOW + MINUTE }] as const) {
      const f = front();
      const s = supervisor(f);
      const word = say(s.ledger);
      s.picked.answer = hold;
      expect(await s.beat()).toEqual({ kind: "held", reason: hold.reason });
      expect(f.sent).toMatchObject([{ input_job_id: word.jobId, purpose: "answer", candidate_digest: sha(noticeText(hold, NOW)!) }]);
      expect(s.pending()).toEqual([]);
    }
  });

  test("이어지는 말 셋에는 글이 셋이고, 박자가 되풀이되거나 까닭이 바뀌어도 늘지 않는다", async () => {
    const f = front();
    const s = supervisor(f);
    const words: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      words.push(say(s.ledger).jobId);
      await s.beat(3);
    }
    s.picked.answer = { reason: "account_waiting", opensAt: null };
    await s.beat(200);
    expect([toWhom(f), f.looked, s.pending(), files(s.dir).length]).toEqual([words, [], [], 3]);
  });

  test("한 박자에 넷까지 순번대로 내고, 답을 기다리는 것이 넷이면 더 내지 않는다", async () => {
    const f = front();
    const s = supervisor(f);
    const words = Array.from({ length: NOTICE_MAX * 2 + 1 }, () => say(s.ledger).jobId);
    let answered = () => {};
    f.state.hold = new Promise((resolve) => (answered = resolve));
    await s.beat(3);
    expect(toWhom(f)).toEqual(words.slice(0, NOTICE_MAX));
    answered();
    await new Promise((resolve) => setImmediate(resolve));
    await s.beat();
    expect(toWhom(f)).toEqual(words.slice(0, NOTICE_MAX * 2));
    await s.beat();
    expect([toWhom(f), s.pending()]).toEqual([words, []]);
  });

  test("갈 계정이 있거나 까닭을 모르거나 세션이 살아 있으면 내지 않고 말은 대기에 남는다", async () => {
    const quiet = ACCOUNT_WAITS.filter((reason) => noticeText({ reason, opensAt: null }, NOW) === null);
    for (const answer of [{ account: "acct-a", method: "subscription" } as const, ...quiet.map((reason) => ({ reason, opensAt: null }))]) {
      const f = front();
      const s = supervisor(f);
      const word = say(s.ledger);
      s.picked.answer = answer;
      await s.beat(2);
      expect([answer, f.sent, s.pending()]).toEqual([answer, [], [word.jobId]]);
    }
    const f = front();
    const s = supervisor(f);
    beginSession(s.ledger);
    const word = say(s.ledger);
    expect(await s.beat(2)).toMatchObject({ kind: "idle" });
    expect([f.sent, s.pending()]).toEqual([[], [word.jobId]]);
  });

  test("현관의 인사 전이거나 접수가 닫혔거나 정지 세대를 모르면 적지도 내지도 않고, 풀리면 낸다", async () => {
    const shut: ((s: ReturnType<typeof supervisor>, f: ReturnType<typeof front>) => void)[] = [(_, f) => (f.state.handshake = "none"), (s) => (s.gate.open = false), (s) => (s.gate.stop = null)];
    for (const close of shut) {
      const f = front();
      const s = supervisor(f);
      const word = say(s.ledger);
      close(s, f);
      await s.beat(2);
      // 박자를 지나지 않고 곧바로 불러도 같다.
      s.notices.notice(LIMITED);
      expect([f.sent, files(s.dir), s.pending()]).toEqual([[], [], [word.jobId]]);
      Object.assign(s.gate, { open: true, stop: 0 });
      f.state.handshake = "agreed";
      await s.beat();
      expect(toWhom(f)).toEqual([word.jobId]);
    }
  });

  test("맨 앞이 경보여도 관리자의 말에 글이 나가고, 경보는 글 없이 대기에 남는다. 현관이 넣지 않은 입력에도 내지 않는다", async () => {
    const f = front();
    const s = supervisor(f);
    const alerts = Array.from({ length: NOTICE_MAX }, () => say(s.ledger, { source: "alert" }).jobId);
    const own = id();
    must(s.ledger.enqueueInput({ requestId: own, source: "admin", sourceRef: { ref: `inbox/${own}`, expiresAt: NOW + HOUR }, receivedAt: NOW }));
    const word = say(s.ledger);
    await s.beat(2);
    expect([toWhom(f), s.pending()]).toEqual([[word.jobId], [...alerts, own]]);
  });

  test("계정이 풀리면 안내한 말은 닫힌 채이고 그 뒤의 말만 세션을 기다린다", async () => {
    const f = front();
    const s = supervisor(f);
    say(s.ledger);
    await s.beat();
    s.picked.answer = { account: "acct-a", method: "subscription" };
    const next = say(s.ledger);
    await s.beat(3);
    expect([f.sent.length, s.pending()]).toEqual([1, [next.jobId]]);
  });
});

describe("이어 묻기", () => {
  test("등록 직후 답을 잃고 감독이 다시 떠도 글은 하나다: 까닭과 시각이 바뀌어도 같은 작업의 처음 바이트를 다시 싣고, 그 말은 대기에 없다", async () => {
    const f = front();
    f.state.status = null;
    const first = supervisor(f);
    const word = say(first.ledger);
    await first.beat();
    first.ledger.close();

    const g = front();
    g.state.known = false;
    const again = supervisor(g, first.path, first.dir);
    again.picked.answer = { reason: "account_waiting", opensAt: null };
    expect(again.pending()).toEqual([]);
    await again.beat(5);
    expect(g.looked).toEqual([f.sent[0]!.job_id]);
    expect([f.sent.length, g.sent]).toEqual([1, f.sent]);
    expect(g.sent).toMatchObject([{ input_job_id: word.jobId, candidate_digest: sha(LIMITED_TEXT) }]);
    expect([files(first.dir).length, again.notes]).toEqual([1, [{ step: "resume", outcome: "answered", reason: "confirmed" }]]);
  });

  test("계정이 풀려 고르기가 부르지 않아도 이어 묻고, 확정 전이면 묻는 간격을 두 배씩 늘려 상한에서 멈추며, 확정을 보면 더 묻지 않는다", async () => {
    const f = front();
    f.state.status = { state: "pending" };
    const s = supervisor(f);
    say(s.ledger);
    await s.beat();
    s.picked.answer = { account: "acct-a", method: "subscription" };
    const asked: number[] = [];
    for (let beat = 2; beat <= 4 * NOTICE_BACKOFF_MAX_BEATS; beat += 1) {
      const before = f.looked.length;
      await s.beat();
      if (f.looked.length > before) asked.push(beat);
    }
    const gaps = asked.map((at, i) => at - (asked[i - 1] ?? 1));
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 64, 64, 64]);
    f.state.status = POSTED;
    await s.beat(NOTICE_BACKOFF_MAX_BEATS);
    const settled = f.looked.length;
    await s.beat(4 * NOTICE_BACKOFF_MAX_BEATS);
    expect([f.sent.length, f.looked.length]).toEqual([1, settled]);
  });

  test("새 말이 박자마다 넷씩 몰려도 새 말과 이어 물을 안내가 같은 박자에 넷씩 나가, 모두 만료 전에 현관에 닿는다", async () => {
    for (const lost of [1, 3, NOTICE_MAX]) {
      const f = front();
      f.state.status = null;
      const s = supervisor(f);
      const first = Array.from({ length: lost }, () => say(s.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("곧 만료"), expiresAt: NOW + 3_000 } }).jobId);
      await s.beat();
      Object.assign(f.state, { status: POSTED, known: false });
      const later: string[] = [];
      for (const second of [1, 2]) {
        s.time.at = NOW + second * 1_000;
        for (let i = 0; i < NOTICE_MAX; i += 1) later.push(say(s.ledger).jobId);
        const before = f.sent.length;
        await s.beat();
        expect([lost, toWhom(f).slice(before).sort()]).toEqual([lost, [...later.slice(-NOTICE_MAX), ...(second === 1 ? first : [])].sort()]);
      }
      expect([lost, s.pending()]).toEqual([lost, []]);
    }
  });

  test("이어 묻기의 둘이 답을 기다리고 둘이 차례인 박자가 이어져도, 새 말은 온 박자에 등록되고 이어 묻기도 줄지 않는다", async () => {
    for (const [open, beats] of [[NOTICE_MAX, 1], [3 * NOTICE_MAX, 10]] as const) {
      const f = front();
      f.state.status = null;
      const first = supervisor(f);
      for (let i = 0; i < open; i += 1) say(first.ledger);
      await first.beat(open / NOTICE_MAX);
      expect([open, first.pending()]).toEqual([open, []]);
      first.ledger.close();

      // 먼저 물은 둘은 답이 오지 않고, 나머지는 바로 확정 전이라는 답을 받는다.
      const base = front();
      base.state.status = { state: "pending" };
      const { link } = base;
      const g = { ...base, link: { ...link, lookupJob: (job: JobRef) => (base.looked.length < 2 ? (base.looked.push(job.job_id), new Promise<LookupOutcome>(() => {})) : link.lookupJob(job)) } as FrontDoorLink };
      const again = supervisor(g, first.path, first.dir);
      await again.beat();
      expect([open, g.looked.length]).toEqual([open, NOTICE_MAX]);
      for (let i = 1; i <= beats; i += 1) {
        const word = say(again.ledger);
        await again.beat();
        expect([open, i, toWhom(g).at(-1), again.pending(), g.looked.length]).toEqual([open, i, word.jobId, [], NOTICE_MAX + 2 * i]);
      }
    }
  });

  test("이어 물을 안내를 읽지 못한 박자에도 새 안내는 나가고, 이미 등록한 말에는 하나 더 나가지 않는다", async () => {
    const f = front();
    f.state.status = null;
    const s = supervisor(f);
    const words = [say(s.ledger).jobId];
    await s.beat();
    const read = s.ledger.peekOpenNotices.bind(s.ledger);
    s.ledger.peekOpenNotices = () => ({ known: false, reason: "io" });
    words.push(say(s.ledger).jobId);
    await s.beat(3);
    const resumed = () => s.notes.filter((note) => note.step === "resume").length;
    expect([toWhom(f), resumed(), s.pending()]).toEqual([words, 0, []]);
    s.ledger.peekOpenNotices = read;
    await s.beat();
    expect([toWhom(f), resumed()]).toEqual([words, 2]);
  });

  test("확정한 안내가 하한과 벽시계 사이에 만료됐어도 자리를 쓰지 않아, 아직 열린 넷이 모두 같은 박자에 닿는다", async () => {
    const until = (ms: number) => ({ sourceRef: { ref: `source-store/${id()}`, digest: digest(`${ms}`), expiresAt: NOW + ms } });
    const f = front();
    const first = supervisor(f);
    say(first.ledger, until(10_000));
    await first.beat();
    first.time.at = NOW + 1_000;
    f.state.status = null;
    const open = [10_200, 10_300, 10_400, 10_500].map((ms) => say(first.ledger, until(ms)).jobId);
    await first.beat();
    first.ledger.close();

    const g = front();
    g.state.known = false;
    const again = supervisor(g, first.path, first.dir);
    Object.assign(again.time, { at: NOW + 10_001, floor: NOW + 9_999 });
    await again.beat();
    expect([toWhom(g), g.looked.length]).toEqual([open, NOTICE_MAX]);
    expect(again.notes).toEqual(open.map(() => ({ step: "resume", outcome: "answered", reason: "confirmed" })));
  });

  test("이어 물을 것을 고른 뒤에 만료된 안내는 자리를 바로 내줘, 아직 열린 넷이 모두 같은 박자에 닿는다", async () => {
    const until = (ms: number) => ({ sourceRef: { ref: `source-store/${id()}`, digest: digest(`${ms}`), expiresAt: NOW + ms } });
    const f = front();
    f.state.status = null;
    const first = supervisor(f);
    const words = [10_000, 10_200, 10_300, 10_400, 10_500].map((ms) => say(first.ledger, until(ms)).jobId);
    await first.beat(2);
    first.ledger.close();

    const g = front();
    g.state.known = false;
    const again = supervisor(g, first.path, first.dir);
    // 고를 때 읽은 시각은 만료 전이고, 그 뒤로는 첫 안내만 만료된 시각이다.
    let read = 0;
    Object.defineProperty(again.time, "at", { get: () => NOW + (read++ === 0 ? 9_999 : 10_001) });
    again.time.floor = NOW + 9_999;
    again.notices.beat();
    await new Promise((resolve) => setImmediate(resolve));
    expect(toWhom(g)).toEqual(words.slice(1));
    expect(again.notes.map(({ outcome }) => outcome).sort()).toEqual(["answered", "answered", "answered", "answered", "withheld"]);
  });

  test("이어 묻기의 자리가 모두 찬 박자에는 시계를 읽지 않는다. 자리가 나면 남은 안내를 묻는다", async () => {
    const f = front();
    f.state.status = null;
    const s = supervisor(f);
    for (let i = 0; i <= NOTICE_MAX; i += 1) say(s.ledger);
    await s.beat(2);
    s.ledger.close();

    const g = front();
    let release = () => {};
    g.state.hold = new Promise((resolve) => (release = resolve));
    const again = supervisor(g, s.path, s.dir);
    again.time.floor = NOW;
    let read = 0;
    Object.defineProperty(again.time, "at", { get: () => (read += 1, NOW) });
    again.notices.beat();
    await new Promise((resolve) => setImmediate(resolve));
    expect([g.looked.length, read > 0]).toEqual([NOTICE_MAX, true]);
    read = 0;
    again.notices.beat();
    await new Promise((resolve) => setImmediate(resolve));
    expect([g.looked.length, read]).toEqual([NOTICE_MAX, 0]);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    again.notices.beat();
    await new Promise((resolve) => setImmediate(resolve));
    expect(g.looked.length).toBe(NOTICE_MAX + 1);
  });

  test("이어 물을 안내가 있어도 시각을 모르는 박자에는 묻지 않고, 알게 되면 묻는다", async () => {
    const f = front();
    f.state.status = null;
    const s = supervisor(f);
    say(s.ledger);
    await s.beat();
    Object.assign(s.time, { at: Number.NaN, floor: NOW });
    const asked = f.looked.length;
    s.notices.beat();
    await new Promise((resolve) => setImmediate(resolve));
    expect([f.looked.length, s.notes.length, s.ledger.health()]).toEqual([asked, 1, { writable: true }]);
    s.time.at = NOW;
    await s.beat();
    expect([f.looked.length, s.notes.at(-1)?.step]).toEqual([asked + 1, "resume"]);
  });

  test("하한이 늦어 이미 만료된 안내가 열린 것으로 보여도 묻지도 싣지도 않는다. 하한이 아직 없으면 그 박자를 건너뛴다", async () => {
    const f = front();
    f.state.status = null;
    const first = supervisor(f);
    say(first.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest("곧 만료"), expiresAt: NOW + 3_000 } });
    await first.beat();
    first.ledger.close();
    const g = front();
    const again = supervisor(g, first.path, first.dir);
    Object.assign(again.time, { at: NOW + 4_000, floor: 0 });
    again.notices.beat();
    await new Promise((resolve) => setImmediate(resolve));
    expect(again.notes).toEqual([]);
    again.time.floor = NOW + 2_000;
    for (let i = 0; i < 3; i += 1) {
      again.notices.beat();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect([g.looked, g.sent, again.notes]).toEqual([[], [], []]);
  });

  test("이어 물을 안내가 넷보다 많으면 만료가 가까운 것부터 묻는다", async () => {
    const f = front();
    f.state.status = null;
    const first = supervisor(f);
    const hours = [5, 2, 6, 1, 4, 3];
    for (const hour of hours) say(first.ledger, { sourceRef: { ref: `source-store/${id()}`, digest: digest(`${hour}`), expiresAt: NOW + hour * HOUR } });
    await first.beat(2);
    first.ledger.close();
    const jobs = new Map(f.sent.map((body, i) => [body.job_id, hours[i]]));
    const g = front();
    const again = supervisor(g, first.path, first.dir);
    await again.beat();
    expect(g.looked.map((job) => jobs.get(job))).toEqual([1, 2, 3, 4]);
    await again.beat();
    expect(g.looked.map((job) => jobs.get(job))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("이어 물을 안내가 없으면 접수 문도 현관도 보지 않는다", async () => {
    const f = front();
    const s = supervisor(f);
    say(s.ledger);
    let looks = 0;
    s.intake.intakeOpen = () => (looks += 1) > 0;
    for (let i = 0; i < 3; i += 1) s.notices.beat();
    expect([looks, f.sent, f.looked, s.notes]).toEqual([0, [], [], []]);
  });

  test("정지 뒤 세대가 바뀌면 옛 안내를 묻지도 다시 싣지도 않고, 새로 내지도 않는다", async () => {
    const f = front();
    f.state.status = null;
    const s = supervisor(f);
    say(s.ledger);
    await s.beat();
    const looked = f.looked.length;
    s.gate.open = false;
    await s.beat(3);
    Object.assign(s.gate, { open: true, stop: 1 });
    f.state.status = POSTED;
    await s.beat(20);
    expect([f.sent.length, f.looked.length, s.pending()]).toEqual([1, looked, []]);
    expect(s.notes.at(-1)).toEqual({ step: "resume", outcome: "withheld", reason: "generation_changed" });
  });

  test("끝낼 때는 답을 기다리는 일이 끝나야 돌아오고, 그 뒤로는 내지 않는다", async () => {
    const f = front();
    const s = supervisor(f);
    say(s.ledger);
    let answered = () => {};
    f.state.hold = new Promise((resolve) => (answered = resolve));
    await s.beat();
    let stopped = false;
    const stopping = s.notices.stop().then(() => (stopped = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    answered();
    await stopping;
    say(s.ledger);
    await s.beat(2);
    expect(f.sent.length).toBe(1);
  });
});

describe("잊기와 취소", () => {
  // 세션 하나가 앞말을 받은 뒤 끝났고, 그 앞말을 잊었다.
  function afterForgotten(f: ReturnType<typeof front>) {
    const s = supervisor(f);
    const before = say(s.ledger);
    const old = beginSession(s.ledger);
    must(s.ledger.setProcessedSeq({ sessionId: old.sessionId, processedSeq: 1 }));
    must(s.ledger.recordStopInstruction({ runId: old.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now: NOW, reason: "daily_rotation" }));
    forget(s.ledger, before.sourceRef.ref);
    return s;
  }

  test("마지막 세션에 잊은 말이 있어도 뒤의 말에 안내가 나가고 이어 물으며, 보관 정리가 그 글을 지우지 않는다", async () => {
    const f = front();
    f.state.status = null;
    const s = afterForgotten(f);
    const word = say(s.ledger);
    await s.beat();
    f.state.known = false;
    f.state.status = POSTED;
    await s.beat(4);
    expect([toWhom(f), s.pending()]).toEqual([[word.jobId, word.jobId], []]);
    expect(new Set(f.sent.map((body) => body.job_id)).size).toBe(1);
    const kept = s.ledger.frontDoorReplyRetention();
    if (!kept.known) throw new Error("보존 목록");
    expect(kept.value.map((row) => [row.inputJobId, row.closed])).toEqual([[word.jobId, false]]);
    expect(sweepReplies(s.backend, { registered: kept.value, now: NOW, orphanBefore: 0 }, ledgerReplyClosures(s.ledger))).toMatchObject({ status: "ok", deleted: [] });
    const closing = s.ledger.closeExpiredFrontDoorReplies({ recipient: "front-door", jobIds: [f.sent[0]!.job_id] });
    expect(closing).toEqual({ known: true, value: [] });
  });

  test("그 말 자신을 잊거나 취소했으면 내지 않고, 등록한 뒤에 그랬으면 다시 싣지 않는다", async () => {
    const closes = [(ledger: Ledger, word: FrontDoorInputSubmitInput) => forget(ledger, word.sourceRef.ref), (ledger: Ledger, word: FrontDoorInputSubmitInput) => must(ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: word.jobId, now: NOW }))];
    for (const close of closes) {
      const f = front();
      const s = supervisor(f);
      close(s.ledger, say(s.ledger));
      await s.beat(2);
      expect([f.sent, files(s.dir)]).toEqual([[], []]);
      f.state.status = null;
      const later = say(s.ledger);
      await s.beat();
      close(s.ledger, later);
      Object.assign(f.state, { status: POSTED, known: false });
      await s.beat(8);
      expect(toWhom(f)).toEqual([later.jobId]);
    }
  });
});

describe("읽기 한 번의 실패", () => {
  // n번째 장부 읽기 하나만 실패시킨다. 닿지 않았으면 left가 남는다.
  function failing() {
    const fault = { left: 0 };
    const at = (point: string) => {
      if (point !== "read" || fault.left === 0) return;
      fault.left -= 1;
      if (fault.left === 0) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    };
    return { fault, at };
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  test("이어 묻기의 어느 읽기가 한 번 실패해도 장부는 고장으로 표시되지 않고 뒤의 박자가 이어 묻는다", async () => {
    let reads = 0;
    for (let n = 1; ; n += 1) {
      const f = front();
      f.state.status = null;
      const first = supervisor(f);
      say(first.ledger);
      await first.beat();
      first.ledger.close();
      const g = front();
      g.state.known = false;
      const { fault, at } = failing();
      const again = supervisor(g, first.path, first.dir, at);
      fault.left = n;
      again.notices.beat();
      await flush();
      const reached = fault.left === 0;
      fault.left = 0;
      expect([n, again.ledger.health()]).toEqual([n, { writable: true }]);
      await again.beat(3);
      expect([n, g.sent]).toEqual([n, f.sent]);
      if (!reached) break;
      reads = n;
    }
    expect(reads).toBeGreaterThan(2);
  });

  test("새 안내의 어느 읽기가 한 번 실패해도 같고, 글은 하나다. 등록을 쓰지 못한 것은 고장으로 표시한다", async () => {
    let reads = 0;
    for (let n = 1; ; n += 1) {
      const f = front();
      const { fault, at } = failing();
      const s = supervisor(f, undefined, undefined, at);
      const word = say(s.ledger);
      fault.left = n;
      s.notices.notice(LIMITED);
      const reached = fault.left === 0;
      fault.left = 0;
      expect([n, s.ledger.health()]).toEqual([n, { writable: true }]);
      await flush();
      await s.beat(3);
      expect([n, toWhom(f), s.pending()]).toEqual([n, [word.jobId], []]);
      if (!reached) break;
      reads = n;
    }
    expect(reads).toBeGreaterThan(3);

    // 장부가 등록을 거절하면(문이 본 정지 세대가 장부와 다름) 보관한 파일을 지우기 전에 등록을 한 번 더 읽는다. 그 읽기도 같다.
    let refusedReads = 0;
    for (let n = 1; ; n += 1) {
      const { fault, at } = failing();
      const s = supervisor(front(), undefined, undefined, at);
      const word = say(s.ledger);
      s.gate.stop = 1;
      fault.left = n;
      s.notices.notice(LIMITED);
      await flush();
      const reached = fault.left === 0;
      fault.left = 0;
      expect([n, s.ledger.health(), s.pending()]).toEqual([n, { writable: true }, [word.jobId]]);
      if (!reached) break;
      refusedReads = n;
    }
    expect(refusedReads).toBeGreaterThan(reads);

    const f = front();
    const s = supervisor(f, undefined, undefined, (point) => {
      if (point === "frontdoor_output:before_commit") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    });
    say(s.ledger);
    await s.beat();
    expect([f.sent, s.ledger.health().writable]).toEqual([[], false]);
  });
});

describe("시험 고정 답과 겹칠 때", () => {
  // 표식이 달린 관리자의 말과, 부를 때마다 한 바퀴를 도는 시험 고정 답.
  const marked = (ledger: Ledger) => say(ledger, { testReplyMark: { replyJobId: id() } });
  function testReply(s: ReturnType<typeof supervisor>, f: ReturnType<typeof front>, notes: TestReplyNote[] = []) {
    const fires: (() => void)[] = [];
    const loop = createTestReply({ ledger: s.ledger, backend: s.backend, gate: s.intake, current: () => f.link, now: () => s.time.at, random: s.random, everyMs: 1_000, setTimer: (_ms, fire) => (fires.push(fire), () => {}), observe: (note) => notes.push(note) });
    return () => {
      loop.kick();
      for (const fire of fires.splice(0)) fire();
      return new Promise((resolve) => setImmediate(resolve));
    };
  }
  const texts = (f: ReturnType<typeof front>) => f.sent.map((body) => [body.input_job_id, body.candidate_digest === sha(TEST_REPLY_TEXT) ? "시험 답" : "안내"]);

  test("한 말에는 먼저 등록된 고정 글 하나만 나간다", async () => {
    const f = front();
    const s = supervisor(f);
    const round = testReply(s, f);
    const replied = marked(s.ledger);
    await round();
    await s.beat(3);
    expect([texts(f), s.pending()]).toEqual([[[replied.jobId, "시험 답"]], [replied.jobId]]);
    const noticed = marked(s.ledger);
    await s.beat();
    await round();
    await s.beat(3);
    expect(texts(f)).toEqual([[replied.jobId, "시험 답"], [noticed.jobId, "안내"]]);
  });

  test("시험 고정 답이 앞 표식의 답을 기다리는 사이 안내된 말에도 하나다", async () => {
    const f = front();
    const s = supervisor(f);
    const round = testReply(s, f);
    const words = [marked(s.ledger).jobId, marked(s.ledger).jobId];
    let answered = () => {};
    f.state.hold = new Promise((resolve) => (answered = resolve));
    await round();
    const [first] = toWhom(f);
    await s.beat();
    answered();
    await new Promise((resolve) => setImmediate(resolve));
    await s.beat(3);
    expect(texts(f)).toEqual([[first!, "시험 답"], [words.find((word) => word !== first)!, "안내"]]);
  });

  test("안내가 등록됐는지 보는 읽기가 한 번 실패해도 장부는 고장으로 표시되지 않고, 그 표식은 다음 바퀴에 답한다", async () => {
    const f = front();
    const fault = { left: 0 };
    const s = supervisor(f, undefined, undefined, (point) => {
      if (point === "read" && fault.left > 0 && (fault.left -= 1) === 0) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    });
    const notes: TestReplyNote[] = [];
    const round = testReply(s, f, notes);
    const word = marked(s.ledger);
    // 표식의 목록, 원문의 근거 다음의 읽기다.
    fault.left = 3;
    await round();
    expect([fault.left, notes, f.sent, s.ledger.health()]).toEqual([0, [{ kind: "skipped", reason: "unknown" }], [], { writable: true }]);
    await round();
    expect(texts(f)).toEqual([[word.jobId, "시험 답"]]);
  });
});

test("안내할 입력의 읽기는 시계가 무효면 모름이고, 그 때문에 장부가 고장으로 표시되지 않는다", () => {
  const s = supervisor(front());
  const word = say(s.ledger);
  expect(s.ledger.peekNoticeInputs({ sender: "front-door" })).toEqual({ known: true, value: [word.jobId] });
  s.time.at = Number.NaN;
  expect(s.ledger.peekNoticeInputs({ sender: "front-door" })).toEqual({ known: false, reason: "clock_unavailable" });
  s.time.at = NOW;
  expect(s.pending()).toEqual([word.jobId]);
});

test("등록에 남은 바이트가 그 글의 B-F04 바이트다", async () => {
  const f = front();
  const s = supervisor(f);
  say(s.ledger);
  await s.beat();
  const [stored] = files(s.dir);
  expect(readFileSync(join(stored!.parentPath, stored!.name)).includes(Buffer.from(replyContent(LIMITED_TEXT)!))).toBe(true);
});

describe("세션이 바뀌어 끝맺지 못한 말", () => {
  const TEXT = "대화가 새로 시작돼 이 말의 답을 끝내지 못했어요. 필요하면 다시 부탁해 주세요.";
  const PUBLISHED = "대화가 새로 시작돼 이 말의 답을 끝내지 못했어요. GitHub에 PR이 생겼는지 먼저 봐 주세요. 필요하면 다시 부탁해 주세요.";
  type Session = ReturnType<typeof beginSession>;
  type World = ReturnType<typeof supervisor>;

  // 첫 세션이 살아 있는 감독. 시각은 after가 분 단위로 앞으로 옮긴다.
  function chat(f = front()) {
    const disk = { broken: false };
    const s = supervisor(f, undefined, undefined, (point) => {
      if (disk.broken && point === "read") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    });
    let session = beginSession(s.ledger);
    const first = session;
    const after = (minutes: number) => void (s.time.at += minutes * MINUTE);
    const read = (word: FrontDoorInputSubmitInput, into: Session = session) => {
      const inputs = s.ledger.listInputs();
      if (!inputs.known) throw new Error("입력");
      must(s.ledger.setProcessedSeq({ sessionId: into.sessionId, processedSeq: inputs.value.find((row) => row.requestId === word.jobId)!.seq }));
      return word;
    };
    // 말 하나를 받아 지금 세션에 넣는다.
    const hear = (over: Partial<FrontDoorInputSubmitInput> = {}) => read(say(s.ledger, { now: s.time.at, ...over }));
    // 본체의 답. 현관은 늘 받는다. 시작을 알린 글의 목적은 시작 구분을 켠 감독이면 start, 끈 감독이면 answer다.
    const answer = async (word: FrontDoorInputSubmitInput, text = "답", purpose: ReplyPurpose = "answer") => {
      const own = createReplyCandidates({ ledger: s.ledger, backend: s.backend, gate: s.intake, current: () => front().link, now: () => s.time.at, random: s.random });
      expect((await own.answer({ inputJobId: word.jobId, callKey: { producer: "tool", key: id() }, text, purpose })).kind).toBe("answered");
    };
    // 지금 세션에 정지를 적고 새 세션을 연다.
    const change = () => (session = beginSession(s.ledger, { now: s.time.at, previous: session }));
    const beat = async (times = 1, on: World = s) => {
      for (let i = 0; i < times; i += 1) {
        on.notices.beat();
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const got = () => f.sent.map((body) => [body.input_job_id, body.candidate_digest]);
    return { ...s, disk, f, first, after, read, hear, answer, change, beat, got };
  }
  // 그 말로 맡긴 진단의 부탁. 배정 전이다.
  const ask = (c: ReturnType<typeof chat>, word: FrontDoorInputSubmitInput) =>
    must(c.ledger.recordToolRequest({ ref: id(), owner: word.jobId, dedupeKey: `start_worker:${id()}`, role: "diagnosis", purpose: "diagnose", sourceRef: `results/${id()}`, inputDigest: digest("q"), sessionId: "session-1", callId: id(), now: c.time.at })).request.ref;
  // 배정까지 한 것.
  function work(c: ReturnType<typeof chat>, word: FrontDoorInputSubmitInput) {
    const { ledger } = c;
    const now = c.time.at;
    const ref = ask(c, word);
    const { run } = must(ledger.assignToolRequest({ ref, runId: id(), snapshotDigest: digest("snapshot"), profileRevision: "profile-1", policyRevision: "policy-1", executorId: "executor/diagnosis/0/store-a", credential: { account: "acct-a", method: "subscription", revision: "cred-1", digest: digest("cred-1") }, deadlineAt: now + 600_000, budgetLeft: 100, now }));
    const start = () => must(ledger.startRun({ runId: run.runId, requestId: id(), stopGeneration: 0, now: c.time.at }));
    const end = () => must(ledger.applyReceipt({ action: "receipt_stopped", receiptId: id(), runId: run.runId, exit: "completed", bodyDigest: digest("stopped"), now: c.time.at }, from(run)));
    const cancel = () => must(ledger.recordStopInstruction({ runId: run.runId, requestId: id(), action: "task_cancel", stopGeneration: 0, now: c.time.at, reason: "requested" }));
    return { ref, runId: run.runId, start, end, cancel };
  }

  test("글자가 봇과 정한 그대로이고, 머리가 하나이며, 공개 검사가 바꾸지 않고, 실패를 알리는 글과 겹치지 않는다", () => {
    expect(INTERRUPTED_HEAD).toBe("대화가 새로 시작돼 이 말의 답을 끝내지 못했어요.");
    expect([interruptedText(false), interruptedText(true)]).toEqual([TEXT, PUBLISHED]);
    for (const text of [TEXT, PUBLISHED]) expect([maskForPublic(text), text.startsWith(INTERRUPTED_HEAD), FIXED_NOTICES.includes(text)]).toEqual([text, true, false]);
  });

  test("답 없이 끊긴 말에 새 세션이 열린 뒤에야 하나 나가고, 되풀이해도 늘지 않으며, 앞의 답한 말과 새 세션의 말에는 나가지 않는다", async () => {
    const c = chat();
    const before = c.hear();
    await c.answer(before);
    const word = c.hear();
    await c.beat(3);
    expect(c.f.sent).toEqual([]);
    c.change();
    await c.beat(20);
    c.hear();
    await c.beat(20);
    expect([c.got(), c.f.looked]).toEqual([[[word.jobId, sha(TEXT)]], []]);
    expect(c.notes).toEqual([{ step: "interrupted", outcome: "answered", reason: "confirmed" }]);
  });

  // 그 말 뒤에 세션이 바뀐 결과. again이면 앞 감독의 메모리가 없는 새 감독이 본다.
  const swapped = async (c: ReturnType<typeof chat>, again: boolean) => {
    c.change();
    if (!again) return void (await c.beat(3));
    c.ledger.close();
    const next = supervisor(c.f, c.path, c.dir);
    next.time.at = c.time.at;
    await c.beat(3, next);
  };

  test("답이라고 적힌 글이 하나라도 있는 말에는, 맡긴 일이 남았거나 늦게 끝났거나 게시 후보를 뒤에 냈어도, 감독이 다시 떴어도 나가지 않는다", async () => {
    type Way = (c: ReturnType<typeof chat>, word: FrontDoorInputSubmitInput) => Promise<void>;
    const LOST = "진단을 맡겼는지 확인할 수 없어 결과를 알려 드리지 못했어요.";
    const ways: [string, Way][] = [
      ["접수 답을 잃고 못 맡겼다고 답함, 일은 배정 전", async (c, word) => (ask(c, word), c.after(1), c.answer(word, LOST))],
      ["접수 답을 잃고 못 맡겼다고 답함, 일은 도는 중", async (c, word) => (work(c, word).start(), c.after(1), c.answer(word, LOST))],
      ["접수 답을 잃고 못 맡겼다고 답함, 일은 그 뒤에 끝남", async (c, word) => {
        const mine = work(c, word);
        mine.start();
        c.after(1);
        await c.answer(word, LOST);
        c.after(1);
        mine.end();
      }],
      ["결과를 답함", async (c, word) => {
        const mine = work(c, word);
        mine.start();
        await c.answer(word, "조사를 시작했다", "start");
        mine.end();
        c.after(1);
        await c.answer(word);
      }],
      ["돌던 일을 거둔 뒤 답함", async (c, word) => {
        const mine = work(c, word);
        mine.start();
        mine.cancel();
        c.after(1);
        await c.answer(word);
      }],
      ["답한 뒤 둘째 일을 맡기고 시작을 알림", async (c, word) => {
        await c.answer(word);
        c.after(1);
        ask(c, word);
        await c.answer(word, "하나 더 조사를 시작했다", "start");
      }],
      ["답한 뒤 게시 후보를 냄", async (c, word) => {
        const mine = work(c, word);
        mine.start();
        mine.end();
        await c.answer(word);
        c.after(1);
        sendOutput(c.ledger, "publication_candidate", { runId: mine.runId, now: c.time.at });
      }],
      // 받아들인 한계다(session-loop.md): 시작 구분이 꺼진 감독은 시작 글도 답으로 낸다.
      ["시작 구분이 꺼진 감독의 시작 글, 일은 도는 중", async (c, word) => (work(c, word).start(), c.answer(word, "조사를 시작했다"))],
      ["시작 글이 비밀 안내로 바뀜", async (c, word) => (work(c, word).start(), c.answer(word, REPLY_WITHHELD_NOTICE, "start"))],
      ["답이 비밀 안내로 바뀜", async (c, word) => c.answer(word, REPLY_WITHHELD_NOTICE)],
    ];
    for (const again of [false, true]) {
      for (const [name, way] of ways) {
        const c = chat();
        await way(c, c.hear());
        c.after(1);
        await swapped(c, again);
        expect([name, again, c.got()]).toEqual([name, again, []]);
      }
    }
  });

  test("목적 start로 시작만 알린 말에는, 맡긴 일이 어떻게 됐든 얼마나 지났든, 감독이 다시 떴어도 하나 나간다", async () => {
    const ways: [string, (c: ReturnType<typeof chat>, word: FrontDoorInputSubmitInput) => void][] = [
      ["도는 중", (c, word) => work(c, word).start()],
      ["알리기 전에 끝남", (c, word) => {
        const mine = work(c, word);
        mine.start();
        mine.end();
      }],
      ["배정 전에 거둠", (c, word) => void must(c.ledger.cancelToolRequest({ ref: ask(c, word), owner: word.jobId, sessionId: "session-1", callId: id(), now: c.time.at }))],
    ];
    for (const again of [false, true]) {
      for (const minutes of [1, 180]) {
        for (const [name, way] of ways) {
          const c = chat();
          const word = c.hear();
          way(c, word);
          c.after(1);
          await c.answer(word, "조사를 시작했다", "start");
          c.after(minutes);
          await swapped(c, again);
          expect([name, minutes, again, c.got()]).toEqual([name, minutes, again, [[word.jobId, sha(TEXT)]]]);
        }
      }
    }
  });

  test("글이 하나도 없는 말: 받은 때나 맡긴 때부터 정해 둔 시간이 지난 뒤의 하루 교체에는 나가지 않고, 그 안이면 끊긴 말로 본다. 맡긴 일이 끝난 때는 보지 않는다", async () => {
    for (const delegated of [false, true]) {
      for (const [idle, sent] of [[INTERRUPTED_WITHIN_MS / MINUTE, 1], [INTERRUPTED_WITHIN_MS / MINUTE + 1, 0]] as const) {
        const c = chat();
        const word = c.hear();
        if (delegated) {
          c.after(20);
          const mine = work(c, word);
          mine.start();
          c.after(5);
          mine.end();
        }
        c.after(delegated ? idle - 5 : idle);
        c.change();
        await c.beat(3);
        expect([delegated, idle, c.f.sent.length]).toEqual([delegated, idle, sent]);
      }
    }
  });

  test("비상 정지로 끊긴 말은 정지가 오래 걸려도 정지를 받은 때로 재서 하나 나간다. 정지보다 오래전에 답 없이 마친 말과, 정지가 풀린 뒤의 세션이 읽고 마친 말에는 나가지 않는다", async () => {
    // 정지 중에는 session_stop이 적히지 않는다. 정지를 받은 줄만 적고, 푼 뒤의 세션 바뀜은 change가 한다.
    const halt = (c: ReturnType<typeof chat>) => must(c.ledger.recordFrontDoorJob({ sender: "front-door", jobId: id(), action: "stop_commit", requestDigest: digest("stop"), now: c.time.at }));
    for (const [idle, sent] of [[5, 1], [INTERRUPTED_WITHIN_MS / MINUTE + 1, 0]] as const) {
      const c = chat();
      c.hear();
      c.after(idle);
      halt(c);
      c.after(180);
      c.change();
      await c.beat(3);
      expect([idle, c.f.sent.length]).toEqual([idle, sent]);
    }
    // 정지 앞에 받았지만 푼 뒤의 세션이 읽은 말: 그 정지는 이 세션의 끝이 아니다.
    const c = chat();
    const word = say(c.ledger, { now: c.time.at });
    halt(c);
    c.after(10);
    c.change();
    c.read(word);
    c.after(INTERRUPTED_WITHIN_MS / MINUTE + 1);
    c.change();
    await c.beat(3);
    expect(c.f.sent).toEqual([]);
  });

  test("긴 앞 턴 뒤에서 기다린 말은 앞의 답이 나간 때부터 센다", async () => {
    const c = chat();
    const long = c.hear();
    const word = say(c.ledger, { now: c.time.at });
    c.after(50);
    await c.answer(long);
    c.read(word);
    c.after(5);
    c.change();
    await c.beat(3);
    expect(c.got()).toEqual([[word.jobId, sha(TEXT)]]);
  });

  test("답 없이 게시 후보를 낸 말에는 GitHub를 먼저 보라는 글이 나간다. 시작만 알린 말도 같다", async () => {
    for (const started of [false, true]) {
      const c = chat();
      const word = c.hear();
      const mine = work(c, word);
      mine.start();
      if (started) await c.answer(word, "고치기 시작했다", "start");
      mine.end();
      sendOutput(c.ledger, "publication_candidate", { runId: mine.runId });
      c.change();
      await c.beat(3);
      expect([started, c.got()]).toEqual([started, [[word.jobId, sha(PUBLISHED)]]]);
    }
  });

  test("경보의 말, 취소하거나 잊은 말, 만료된 말, 실패 글이 이미 나간 말에는 나가지 않고, 더 앞의 말로 넘어가지도 않는다", async () => {
    const ways: [string, (c: ReturnType<typeof chat>) => Promise<void> | void][] = [
      ["경보", (c) => void c.hear({ source: "alert" })],
      ["취소", (c) => void must(c.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: id(), requestDigest: digest("cancel"), inputJobId: c.hear().jobId, now: NOW }))],
      ["잊음", (c) => void forget(c.ledger, c.hear().sourceRef.ref)],
      ["만료", (c) => void c.hear({ sourceRef: { ref: `source-store/${id()}`, digest: digest("s"), expiresAt: NOW + MINUTE } })],
      ...FIXED_NOTICES.map((text): [string, (c: ReturnType<typeof chat>) => Promise<void>] => [
        text,
        async (c) => {
          const word = c.hear();
          if (text.startsWith("지금은 답하지 못했어요.")) work(c, word).start();
          await c.answer(word, text);
        },
      ]),
    ];
    for (const [name, close] of ways) {
      const c = chat();
      c.hear();
      await close(c);
      c.after(2);
      c.change();
      await c.beat(3);
      expect([name, c.f.sent, files(c.dir).length]).toEqual([name, [], FIXED_NOTICES.includes(name) ? 1 : 0]);
    }
  });

  test("다른 말을 처리하던 중에 앞말을 잊어 세션이 끝나면, 잊은 말에는 내지 않고 처리하던 말에 낸다", async () => {
    const c = chat();
    const gone = c.hear();
    await c.answer(gone);
    const word = c.hear();
    forget(c.ledger, gone.sourceRef.ref);
    c.change();
    await c.beat(3);
    expect(c.got()).toEqual([[word.jobId, sha(TEXT)]]);
  });

  test("지우기 확인을 부탁한 말은 끝난 말이다: 그 버튼으로 지워 세션이 끝나도 내지 않는다. 부탁하지 않은 말, 다른 말이 부탁한 말, 게시의 확인 카드를 낸 말에는 낸다", async () => {
    type Chat = ReturnType<typeof chat>;
    const shown = (c: Chat) => {
      const f = front();
      f.state.status = { state: "confirmed", result: { outcome: "shown" } };
      return { ledger: c.ledger, gate: c.intake, current: () => f.link, now: () => c.time.at, random: c.random };
    };
    const askErase = async (c: Chat, word: FrontDoorInputSubmitInput) => {
      const live = c.ledger.liveSession();
      if (!live.known || live.value === null) throw new Error("세션 없음");
      const { ask_forget } = createEraseWiring({ ledger: c.ledger, outputs: shown(c), replyWaitMs: 0, monoNow: () => 0 });
      const facts = { runId: c.first.runId, session: { id: c.first.sessionId, generation: live.value.generation }, inputJobId: word.jobId, callId: id(), receivedAt: c.time.at };
      expect(await ask_forget(facts, {}, 0, () => true)).toEqual({ outcome: "ok", tool: "ask_forget" });
    };
    const publishCard = async (c: Chat, word: FrontDoorInputSubmitInput) => {
      const fields = { input_job_id: word.jobId, candidate_digest: digest("게시 후보") };
      expect(fields.candidate_digest).not.toBe(ERASE_CONFIRM_DIGEST);
      expect((await createFrontDoorOutputs(shown(c)).issue({ action: "approval_card_request", fields })).kind).toBe("answered");
    };
    const ways: [string, (c: Chat, gone: FrontDoorInputSubmitInput, word: FrontDoorInputSubmitInput) => Promise<void> | void, boolean][] = [
      ["그 말이 부탁함", (c, _gone, word) => (c.read(word), askErase(c, word)), false],
      ["부탁하지 않음", (c, _gone, word) => void c.read(word), true],
      ["다른 말이 부탁함", async (c, gone, word) => (await askErase(c, gone), void c.read(word)), true],
      ["게시의 확인 카드", (c, _gone, word) => (c.read(word), publishCard(c, word)), true],
    ];
    for (const [name, way, noticed] of ways) {
      const c = chat();
      const gone = c.hear();
      const word = say(c.ledger, { now: c.time.at });
      await way(c, gone, word);
      c.after(1);
      forget(c.ledger, gone.sourceRef.ref);
      c.change();
      const read = c.ledger.peekInterruptedInput({ sender: "front-door", at: c.time.at, withinMs: INTERRUPTED_WITHIN_MS, isStart: () => false });
      expect([name, read]).toEqual([name, { known: true, value: noticed ? { inputJobId: word.jobId, published: false } : null }]);
      await c.beat(3);
      expect([name, c.got()]).toEqual([name, noticed ? [[word.jobId, sha(TEXT)]] : []]);
    }
  });

  test("세션이 잇달아 바뀌고 사이의 세션이 말을 하나도 읽지 않았어도 하나이고, 앞 세션이 읽었다는 것을 늦게 알아도 하나다", async () => {
    for (const late of [false, true]) {
      const c = chat();
      const word = late ? say(c.ledger) : c.hear();
      c.change();
      const second = c.change();
      if (late) {
        await c.beat(2);
        expect(c.f.sent).toEqual([]);
        const inputs = c.ledger.listInputs();
        if (!inputs.known) throw new Error("입력");
        must(c.ledger.setProcessedSeq({ sessionId: second.sessionId, processedSeq: inputs.value[0]!.seq, firstRunId: c.first.runId }));
      }
      await c.beat(2);
      c.change();
      await c.beat(20);
      expect([late, c.got()]).toEqual([late, [[word.jobId, sha(TEXT)]]]);
    }
  });

  test("현관의 답을 잃고 감독이 다시 떠도 같은 작업의 같은 바이트이고, 확정한 뒤로는 더 싣지 않는다", async () => {
    const c = chat();
    const word = c.hear();
    c.change();
    c.f.state.status = null;
    await c.beat();
    expect(c.f.sent.length).toBe(1);
    c.ledger.close();
    Object.assign(c.f.state, { status: POSTED, known: false });
    const again = supervisor(c.f, c.path, c.dir);
    await c.beat(200, again);
    expect([c.got(), new Set(c.f.sent.map((body) => body.job_id)).size]).toEqual([[[word.jobId, sha(TEXT)], [word.jobId, sha(TEXT)]], 1]);
  });

  test("현관의 인사 전이거나 접수가 닫혔거나 하한이 없으면 내지 않고, 읽기가 실패해도 장부는 고장으로 표시되지 않으며, 풀리면 하나 나간다", async () => {
    const shuts: ((c: ReturnType<typeof chat>) => () => void)[] = [
      (c) => ((c.f.state.handshake = "none"), () => (c.f.state.handshake = "agreed")),
      (c) => ((c.gate.open = false), () => (c.gate.open = true)),
      (c) => ((c.time.floor = 0), () => (c.time.floor = null)),
      (c) => ((c.disk.broken = true), () => (c.disk.broken = false)),
    ];
    for (const shut of shuts) {
      const c = chat();
      const word = c.hear();
      c.change();
      const reopen = shut(c);
      await c.beat(3);
      expect([c.f.sent, files(c.dir)]).toEqual([[], []]);
      reopen();
      await c.beat(3);
      expect(c.got()).toEqual([[word.jobId, sha(TEXT)]]);
    }
  });
});
