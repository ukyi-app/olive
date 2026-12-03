// 시험 클러스터의 고정 답 도구(D-233). 시험 허용(진입점의 OLIVE_TEST_REPLY=on: OLIVE_ENVIRONMENT=vm, 실제 현관, 대역 꺼짐일 때만)인
// 감독에서만 조립이 만든다. 운영 도구가 아니다: 출력을 부르는 운영 생산자는 O10이다(D-223).
//
// 하는 것 둘:
// 1. 표식(testReplyMarks): 현관 효과 처리기(effects.ts)가 입력을 적용할 때 출처가 admin이면 답 글 출력 job_id 하나를 배정해 넘긴다. 장부가
//    그 적용이 새 admin 입력을 queued로 확정할 때만 같은 트랜잭션에 대기 표식(판 18)으로 적는다. 수신 처리는 답 글을 기다리지 않는다.
// 2. 처리 루프(createTestReply): 링크 밖에서 주기마다(그리고 입력을 받은 직후 한 번) 열린 표식을 장부에서 읽어, 표식마다 고정 문구 하나로
//    답 글 내부 연산(reply-candidates.ts)을 부른다. 한 바퀴에 표식 ROUND_MAX개까지, 한 번에 하나씩이다.
//
// 받는 것이 없다: 문구는 아래 상수 하나, 받는 쪽·목적지는 내부 연산과 현관이 입력에서 정하고, 작업자·모델·자유 문구를 받지 않는다.
// 실제로 내는 조건(바퀴마다, 표식마다 다시 본다): 지금 링크가 인증·agreed이고 조립의 접수 문이 열려 있다(복원 완료·정지 없음·끝내는 중
// 아님을 그 문이 함께 본다). 실행 직전에 입력(같은 현관·기한·취소·잊음)과 두 세대가 표식 그대로인지 다시 본다. 세대가 바뀐 표식과 닫힌
// 입력의 표식은 이 프로세스에서 다시 보지 않는다(되돌아가지 않는다).
// 다시 낼 때는 표식의 job_id로만 한다: 내부 연산이 같은 호출 키의 등록을 찾아 같은 작업을 묻고(job_lookup) 현관이 모를 때만 같은 본문을
// 다시 싣는다. 새 job_id를 만들지 않는다. 확정 전이거나 답이 없으면 다음 조회까지 물러난다(BACKOFF_MAX_BEATS).
// 함정: 답 글 처리를 수신 처리(link.ts의 receive, 효과 처리기의 apply) 안에서 기다리면 그 답을 받을 다음 봉투가 막힌다. 그래서 표식만
// 트랜잭션에 남기고 일은 이 루프가 한다.
import type { FrontDoorTestReplyMark, Ledger } from "../../ledger/index.ts";
import type { Random } from "../dispatch/ports.ts";
import { createReplyCandidates, type ReplyDeps, type ReplyOutcome } from "./reply-candidates.ts";

const FRONT_DOOR = "front-door";

// 고정 답의 문구. B-F04 바이트는 {"v":1,"text":"시험 답입니다."}(37바이트)다(src/contract/v2.md의 B-F04 벡터와 같다).
export const TEST_REPLY_TEXT = "시험 답입니다.";

// 한 바퀴에 내부 연산을 부르는 표식 수의 상한. 묻기·싣기가 한 번에 하나씩이라 한 바퀴의 길이를 이 수로 묶는다.
export const ROUND_MAX = 4;

// 현관이 아직 확정하지 않았거나(pending 등) 답을 받지 못한 표식은 다음 조회까지 박자 수를 1, 2, 4, …로 두 배씩 늘려 물러난다. 상한
// 64박자는 운영 박자 1초에서 약 1분이다: 봇이 확정을 미루는 동안(발송 실패, 답 글 소비 전) 표식 하나가 박자마다 조회 한 건과 기록 한
// 줄(하루 86,400줄)을 내지 않게 하면서, 1분 안에는 다시 묻는다. 결과 갈래가 바뀌면 1박자부터 다시 세고, 확정되면 더 보지 않는다.
// 물러남은 이 프로세스의 메모리에만 있어 재시작 뒤 첫 조회는 바로 한다. 입력을 받은 직후의 바퀴(kick)는 박자를 세지 않으므로 물러나는
// 표식을 앞당기지 않는다.
export const BACKOFF_MAX_BEATS = 64;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// 효과 처리기가 입력마다 부르는 표식 배정. admin이 아닌 출처는 null(표식 없음)이다. 난수를 얻지 못하면 던진다: 처리기가 그 효과에
// 답하지 않고(현관에는 모름) 같은 본문의 재전달이 처음처럼 처리한다. 표식 없이 queued로 확정하면 그 입력의 고정 답을 잃는다.
export function testReplyMarks(random: Random): (source: string) => { replyJobId: string } | null {
  return (source) => {
    if (source !== "admin") return null;
    const raw = random.bytes(16);
    if (!(raw instanceof Uint8Array) || raw.length !== 16) throw new Error("random_unavailable");
    const b = Uint8Array.from(raw);
    b[6] = ((b[6] as number) & 0x0f) | 0x40;
    b[8] = ((b[8] as number) & 0x3f) | 0x80;
    const h = hex(b);
    return { replyJobId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
  };
}

export type TestReplyLedger = ReplyDeps["ledger"] & Pick<Ledger, "frontDoorTestReplyMarks">;

export type TestReplyDeps = Omit<ReplyDeps, "ledger"> & {
  readonly ledger: TestReplyLedger;
  // 바퀴 사이의 쉼(ms, 양의 정수).
  readonly everyMs: number;
  // ms 뒤에 fire를 한 번 부른다. 돌려준 함수는 취소다.
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 기록 한 줄. 갈래 이름뿐이다(job_id·문구 없음). 던져도 무시한다.
  readonly observe?: (note: TestReplyNote) => void;
};

// skipped: 실행 직전 재확인에서 내지 않았다(내부 연산을 부르지 않음). called: 내부 연산의 결과 갈래.
export type TestReplyNote =
  | { readonly kind: "skipped"; readonly reason: "input_closed" | "generation_changed" | "unknown" }
  | { readonly kind: "called"; readonly outcome: string; readonly reason: string | null };

export interface TestReply {
  // 주기를 시작한다. 두 번 불러도 하나다.
  start(): void;
  // 곧(타이머 0) 한 바퀴를 돈다. 부른 쪽은 기다리지 않는다.
  kick(): void;
  // 새 바퀴를 막고 도는 바퀴가 끝나기를 기다린다.
  stop(): Promise<void>;
}

// 이 프로세스에서 그 표식을 더 볼 필요가 없는 결과. 현관이 확정했거나, 내부 연산이 영구히 내지 않는 결과다. 그 밖(모름, 싣지 못함,
// 현관이 받았지만 아직 확정 전)은 다음 바퀴에 같은 job_id로 다시 본다.
function finished(outcome: ReplyOutcome): boolean {
  if (outcome.kind === "answered") return outcome.status.state === "confirmed";
  if (outcome.kind === "refused" || outcome.kind === "withheld") return true;
  if (outcome.kind === "not_recorded") return outcome.reason === "conflict" || outcome.reason === "ledger_input" || outcome.reason === "reference_mismatch";
  if (outcome.kind === "not_sent") return outcome.reason === "seal_refused" || outcome.reason === "input_closed";
  return outcome.kind === "not_prepared" && outcome.reason === "body_malformed";
}

// 같은 job_id로 다시 물어도 곧 달라지지 않을 결과: 현관이 받았지만 확정하지 않았거나, 답을 받지 못했다. 물러남의 대상이다.
function waiting(outcome: ReplyOutcome): boolean {
  return (outcome.kind === "answered" && outcome.status.state !== "confirmed") || outcome.kind === "unanswered";
}

function reasonOf(outcome: ReplyOutcome): string | null {
  if (outcome.kind === "refused" || outcome.kind === "withheld" || outcome.kind === "not_recorded" || outcome.kind === "not_sent" || outcome.kind === "not_prepared") return outcome.reason;
  if (outcome.kind === "unknown") return outcome.stage;
  if (outcome.kind === "unanswered") return outcome.cause;
  return outcome.status.state;
}

export function createTestReply(deps: TestReplyDeps): TestReply {
  if (!Number.isSafeInteger(deps.everyMs) || deps.everyMs <= 0) throw new TypeError("everyMs는 양의 정수다");
  const replies = createReplyCandidates({ ledger: deps.ledger, gate: deps.gate, current: deps.current, now: deps.now, random: deps.random, backend: deps.backend });
  // 이 프로세스에서 끝난 표식(입력 job_id). 재시작하면 비어 열린 표식을 다시 본다(같은 job_id로 묻기부터).
  const settled = new Set<string>();
  let started = false;
  let stopped = false;
  let cancelTimer: (() => void) | null = null;
  let cancelKick: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  // 표식마다 이 프로세스에서 마지막으로 부른 바퀴. 덜 부른 표식부터 고른다: 확정 전(pending)으로 남은 표식이 바퀴 상한을 매번 먼저
  // 차지하면 뒤의 표식이 내도록 차례가 오지 않는다.
  const tried = new Map<string, number>();
  let turn = 0;
  // 주기 박자 수와, 물러나는 표식마다 그 결과 갈래·지금 간격·다음에 부를 수 있는 박자.
  let beat = 0;
  const waits = new Map<string, { readonly key: string; readonly delay: number; readonly due: number }>();

  const note = (value: TestReplyNote) => {
    try {
      deps.observe?.(value);
    } catch {
      // 기록 실패는 일에 영향을 주지 않는다.
    }
  };

  // 실제로 낼 수 있는 연결과 문. 던지면 아니다.
  function ready(): boolean {
    try {
      const link = deps.current();
      if (link === undefined || link.handshake() !== "agreed") return false;
      return deps.gate.intakeOpen() === true && Number.isSafeInteger(deps.gate.stopGeneration());
    } catch {
      return false;
    }
  }

  // 실행 직전의 재확인. 같은 현관이 queued로 확정한 입력이 지금 장부 시각으로 열려 있고(취소·잊음·만료 없음) 두 세대가 표식 그대로인가.
  // 읽지 못한 것(장부·시계·세대 모름)은 닫힘으로 확정하지 않는다(unknown, 다음 바퀴에 다시 본다).
  function eligible(mark: FrontDoorTestReplyMark): "ok" | "input_closed" | "generation_changed" | "unknown" {
    try {
      const input = deps.ledger.frontDoorInputSource({ sender: FRONT_DOOR, inputJobId: mark.inputJobId });
      if (!input.known) return "unknown";
      if (input.value === null) return "input_closed";
      const stop = deps.gate.stopGeneration();
      const epoch = deps.ledger.runEpoch();
      if (!Number.isSafeInteger(stop) || !epoch.known) return "unknown";
      return stop === mark.stopGeneration && epoch.value === mark.executionGeneration ? "ok" : "generation_changed";
    } catch {
      return "unknown";
    }
  }

  async function round(): Promise<void> {
    if (stopped || !ready()) return;
    let marks: FrontDoorTestReplyMark[];
    try {
      const read = deps.ledger.frontDoorTestReplyMarks({ sender: FRONT_DOOR });
      if (!read.known) return;
      marks = read.value;
    } catch {
      return;
    }
    turn += 1;
    const order = marks.filter((mark) => !settled.has(mark.inputJobId) && (waits.get(mark.inputJobId)?.due ?? 0) <= beat).sort((a, b) => (tried.get(a.inputJobId) ?? 0) - (tried.get(b.inputJobId) ?? 0));
    let calls = 0;
    for (const mark of order) {
      if (stopped || calls >= ROUND_MAX) return;
      if (!ready()) return;
      calls += 1;
      tried.set(mark.inputJobId, turn);
      const check = eligible(mark);
      if (check !== "ok") {
        if (check !== "unknown") settled.add(mark.inputJobId);
        note({ kind: "skipped", reason: check });
        continue;
      }
      let outcome: ReplyOutcome;
      try {
        outcome = await replies.answer({
          inputJobId: mark.inputJobId,
          callKey: { producer: "test_reply", key: mark.inputJobId },
          text: TEST_REPLY_TEXT,
          assigned: { jobId: mark.replyJobId, stopGeneration: mark.stopGeneration, executionGeneration: mark.executionGeneration },
        });
      } catch {
        outcome = { kind: "unknown", stage: "ledger" };
      }
      if (finished(outcome)) {
        settled.add(mark.inputJobId);
        waits.delete(mark.inputJobId);
      } else if (waiting(outcome)) {
        const key = `${outcome.kind}:${reasonOf(outcome)}`;
        const last = waits.get(mark.inputJobId);
        const delay = last !== undefined && last.key === key ? Math.min(last.delay * 2, BACKOFF_MAX_BEATS) : 1;
        waits.set(mark.inputJobId, { key, delay, due: beat + delay });
      } else {
        waits.delete(mark.inputJobId);
      }
      note({ kind: "called", outcome: outcome.kind, reason: reasonOf(outcome) });
    }
  }

  // 바퀴는 한 번에 하나다. 도는 중에 다시 부르면 끝난 뒤 한 번 더 돈다.
  function run(): void {
    if (stopped) return;
    if (running !== null) {
      again = true;
      return;
    }
    running = round()
      .catch(() => undefined)
      .finally(() => {
        running = null;
        if (again && !stopped) {
          again = false;
          run();
        }
      });
  }

  function tick(): void {
    cancelTimer = null;
    if (stopped) return;
    beat += 1;
    run();
    cancelTimer = deps.setTimer(deps.everyMs, tick);
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      cancelTimer = deps.setTimer(deps.everyMs, tick);
    },
    kick() {
      if (stopped || cancelKick !== null) return;
      cancelKick = deps.setTimer(0, () => {
        cancelKick = null;
        run();
      });
    },
    async stop() {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      cancelKick?.();
      cancelKick = null;
      while (running !== null) await running;
    },
  };
}
