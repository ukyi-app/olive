// 쓸 계정이 없는 동안의 고정 안내(frontdoor/blocked-notice.ts): 실제 장부, 실제 파일 보관소, 실제 세션 박자에 흉내 낸 링크를 붙여, 어느 말에 글이 몇 개
// 나가고 어느 말이 대기에 남는지 본다. 고르기의 답은 시험이 준다(실제 고르기를 지나는 길은 ../runtime/boot-test-reply-loopback.test.ts). ID와 시각은 지어낸 값이다.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { HandshakeState, JobRef, JobStatus, LookupOutcome } from "../../../src/contract/v2/index.ts";
import type { FrontDoorInputSubmitInput, Ledger } from "../../../src/ledger/index.ts";
import { WAITING_NOTICES } from "../../../src/session/input.ts";
import { ACCOUNT_WAITS, type AccountHold, type AccountRef } from "../../../src/supervisor/accounts/fixed.ts";
import { type SessionLoopPorts, sessionTick } from "../../../src/supervisor/dispatch/session-loop.ts";
import { type BlockedNoticeNote, createBlockedNotice, NOTICE_BACKOFF_MAX_BEATS, NOTICE_MAX, noticeText } from "../../../src/supervisor/frontdoor/blocked-notice.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { maskForPublic } from "../../../src/supervisor/frontdoor/public-check.ts";
import { ledgerReplyClosures, replyContent } from "../../../src/supervisor/frontdoor/reply-candidates.ts";
import { createFileResultBackend } from "../../../src/supervisor/scheduler/result-store-file.ts";
import { sweepReplies } from "../../../src/supervisor/scheduler/result-store.ts";
import { beginSession, digest, id, must, NOW, open, ready, SESSION_EXECUTOR, tempDir, tempPath } from "../../ledger/helpers.ts";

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
function supervisor(f: ReturnType<typeof front>, path = tempPath(), results?: string) {
  const time = { at: NOW };
  const gate = { open: true, stop: 0 as number | null };
  const picked = { answer: LIMITED as AccountHold | AccountRef };
  const ledger = ready(open(path, { clock: () => time.at }));
  const dir = results ?? join(realpathSync(tempDir()), "results");
  if (results === undefined) mkdirSync(dir);
  const made = createFileResultBackend({ dir, maxRecordBytes: 32_768 });
  if (made.status !== "ok") throw new Error("보관소");
  const { backend } = made;
  const notes: BlockedNoticeNote[] = [];
  const random = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const intake = { intakeOpen: () => gate.open, stopGeneration: () => gate.stop };
  const notices = createBlockedNotice({ ledger, backend, gate: intake, current: () => f.link, now: () => time.at, random, observe: (note) => notes.push(note) });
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
  return { ledger, backend, path, dir, time, gate, picked, notes, notices, beat, pending };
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

test("장부의 두 읽기는 시계가 무효면 모름이고, 그 때문에 장부가 고장으로 표시되지 않는다", () => {
  const s = supervisor(front());
  const word = say(s.ledger);
  expect(s.ledger.peekNoticeInputs({ sender: "front-door" })).toEqual({ known: true, value: [word.jobId] });
  s.time.at = Number.NaN;
  expect([s.ledger.peekNoticeInputs({ sender: "front-door" }), s.ledger.peekOpenNotices({ sender: "front-door" })]).toEqual([{ known: false, reason: "clock_unavailable" }, { known: false, reason: "clock_unavailable" }]);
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
