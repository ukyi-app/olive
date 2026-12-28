// 본체가 답할 수 없는 관리자의 말에 감독이 직접 내는 고정 안내. 쓸 모델 계정이 없어 새 세션을 열지 못하는 동안 기다리는 말과, 세션이 바뀌어 앞 세션이
// 끝맺지 못한 말이다. 세션 정책이 있고 실제 현관일 때만 조립(runtime/boot.ts)이 만든다. 계정이 없다는 안내를 여는 것은 본체의 계정을 고르는 감독뿐이고,
// 나머지 둘은 고르지 않는 감독에서도 돈다: 등록한 말은 이미 대기에서 빠져, 묻기를 그만두면 처리도 글도 없이 닫힌다.
//
// 하는 것 셋:
// 1. 안내(notice): 세션 박자가 고르기의 답(기다리는 까닭)을 받은 자리에서 부른다. 출처가 admin인 대기 입력마다 답 글 내부 연산(reply-candidates.ts)을 부른다.
//    경보가 올린 입력은 글 없이 대기에 둔다: 다시 보낼 사람이 없다.
// 2. 이어 묻기(beat): 박자마다 부른다. 등록했지만 현관의 확정을 보지 못한 안내를 같은 job_id로 묻고, 현관이 모를 때만 같은 바이트를 다시 싣는다. 만료가
//    가까운 것부터 본다.
// 3. 끝맺지 못한 말(beat): 새 세션이 시작된 뒤, 앞 세션이 마지막으로 읽었고 답을 끝내지 못한 말 하나에 낸다. 어느 말인지는 장부의 peekInterruptedInput이
//    정한다. 등록한 뒤는 2가 맡는다.
// 셋은 자리(NOTICE_MAX)를 따로 쓰고 서로의 수를 보지 않는다. 나눠 쓰면 어느 쪽을 먼저 주든 다른 쪽이 밀려 만료된다: 새 말은 대기에서, 등록한 말은 글 없이.
//
// 말 하나에 고정 안내 하나다. 호출 키가 그 입력의 job_id라 장부가 둘째 등록을 받지 않고, 등록된 입력은 대기열에서 빠진다(ledger.ts의 #pendingInputs). 기록과 닫힘이 한
// 트랜잭션이라, 등록된 말은 감독이 다시 떠도 계정이 풀려도 세션에 가지 않는다.
//
// 함정: 등록까지 기다림을 두지 않는다. 고르기의 답과 등록 사이에 쉬면 그사이 세션이 열려 처리될 말에 "처리하지 않았다"는 글이 나간다.
// 함정: 이어 묻기는 등록의 바이트로만 한다. 까닭과 시각은 박자마다 달라진다.
// 함정: 장부는 고장을 표시하지 않는 읽기로만 읽는다. 다른 읽기는 한 번 실패하면 감독을 끝낸다. 등록 쓰기와 만료 확정은 답 글 내부 연산의 것 그대로이고,
// 정지 기록은 감독의 모든 효과가 보는 접수 문이 읽는다.
// 함정: 열린 안내는 먼저 공유 시계의 하한으로 찾는다. 시계를 읽으면 낼 안내가 없는 감독의 박자까지 하한을 올린다. 하한은 벽시계보다 늦을 수 있어, 이어 물을
// 것이 있을 때만 시계를 읽고 다시 거른다: 만료된 안내가 자리를 쓰면 아직 열린 안내가 다음 박자로 밀려 만료된다.
import { createHash } from "node:crypto";
import type { FrontDoorReplyCandidate, Ledger } from "../../ledger/index.ts";
import { FAILURE_NOTICES, LEFT_NOTICES } from "../../session/turn-report.ts";
import type { AccountHold } from "../accounts/fixed.ts";
import { DAILY_ROTATION } from "../dispatch/session-loop.ts";
import { createReplyCandidates, issuedPurpose, replyContent, type ReplyDeps, replyFinished, type ReplyOutcome, replyReady, replyReason } from "./reply-candidates.ts";

const FRONT_DOOR = "front-door";

// 답을 함께 기다리는 수의 상한. 갈래마다 따로 센다.
export const NOTICE_MAX = 4;
// 끝나지 않은 안내를 다시 볼 때까지의 박자 수는 1, 2, 4, …로 늘고 여기서 멈춘다. 박자 1초에서 약 1분이다. 메모리에만 있어 다시 뜬 감독은 바로 묻는다.
export const NOTICE_BACKOFF_MAX_BEATS = 64;

const MINUTE_MS = 60_000;
const two = (n: number) => String(n).padStart(2, "0");

// 관리자가 읽을 시각(Asia/Seoul). 오늘이 아니면 날짜를 붙인다. 분 아래는 올린다: 내리면 아직 열리지 않은 때를 말한다.
function clockOf(at: number, now: number): string {
  const local = (ms: number) => new Date(ms + DAILY_ROTATION.utcOffsetMs);
  const then = local(Math.ceil(at / MINUTE_MS) * MINUTE_MS);
  const time = `${two(then.getUTCHours())}:${two(then.getUTCMinutes())}`;
  return then.toISOString().slice(0, 10) === local(now).toISOString().slice(0, 10) ? time : `${then.getUTCMonth() + 1}월 ${then.getUTCDate()}일 ${time}`;
}

// 머리와 끝은 세션의 글(src/session/input.ts의 WAITING_NOTICES)과 글자까지 같아야 한다: 봇이 머리로 실패를 알아본다. 맞는지는 시험이 대조한다.
const notice = (why: string) => `지금은 답할 수 없어요. ${why} 이 말은 처리하지 않았으니 나중에 다시 보내 주세요.`;

// 기다리는 까닭의 글. 글을 내지 않는 까닭이면 null이다: 계정 상태를 아직 모르는 것이라 다음 박자에 다시 본다.
export function noticeText({ reason, opensAt, locked }: AccountHold, now: number): string | null {
  if (reason === "all_blocked") {
    if (locked === true) return notice("모델 로그인에 문제가 있어 관리자 확인이 필요해요.");
    return notice(`모델 사용이 제한돼 있어요.${opensAt === null ? "" : ` ${clockOf(opensAt, now)}쯤 풀려요.`}`);
  }
  if (reason === "account_waiting") return notice("모델 계정에 문제가 있어 관리자 확인이 필요해요.");
  if (reason === "account_switch_capped") return notice(`모델 계정을 바꾼 지 얼마 안 돼 아직 다시 바꾸지 않아요.${opensAt === null ? "" : ` ${clockOf(opensAt, now)}부터 다시 바꿀 수 있어요.`}`);
  return null;
}

// 봇이 이 머리로 답이 아닌 글을 알아본다. 바꾸면 봇도 함께 바꾼다.
export const INTERRUPTED_HEAD = "대화가 새로 시작돼 이 말의 답을 끝내지 못했어요.";
// 세션이 바뀌어 끝맺지 못한 말의 글. published는 그 말에서 게시 후보를 냈는가다: 이미 올라갔을 수 있어, 그대로 다시 부탁하면 둘이 된다.
export const interruptedText = (published: boolean): string => `${INTERRUPTED_HEAD}${published ? " GitHub에 PR이 생겼는지 먼저 봐 주세요." : ""} 필요하면 다시 부탁해 주세요.`;

// 그 말의 마지막 일부터 앞 세션의 정지까지 이보다 길면 답 없이 정상으로 마친 말로 본다. 감독은 턴의 끝을 모른다. 짧게 잡으면 도구를 부르지 않고 길게 답을
// 쓰던 말을 놓치고, 길게 잡으면 답할 것이 없던 말에 하루 교체 뒤 엉뚱한 안내가 나간다. 정지는 감독이 적으므로, 감독이 이보다 오래 꺼져 있었으면 일을 맡기지
// 않은 말은 놓친다.
export const INTERRUPTED_WITHIN_MS = 30 * MINUTE_MS;

// 턴이 실패했다고 세션이 이미 낸 글. 맡긴 일이 남아 있어도 관리자는 그 말이 끝난 것을 안다.
const FAILED_DIGESTS = Object.values(FAILURE_NOTICES)
  .flatMap((text) => [text, ...Object.values(LEFT_NOTICES).map((left) => `${text} ${left}`)])
  .map((text) => createHash("sha256").update(replyContent(text) as Uint8Array).digest("hex"));

// 시작을 알린 글인가. 시작 구분이 꺼진 감독은 그 글도 답으로 내므로 답으로 읽힌다: 그때는 아직 끝나지 않은 일이 끊긴 말임을 말해 준다.
const isStart = (reply: FrontDoorReplyCandidate) => issuedPurpose(reply, reply.requestDigest) === "start";

export type BlockedNoticeDeps = Omit<ReplyDeps, "ledger" | "reads"> & {
  readonly ledger: ReplyDeps["ledger"] & Pick<Ledger, "peekNoticeInputs" | "peekOpenNotices" | "peekInterruptedInput" | "peekReplyReads">;
  // 공유 시계의 지금 하한. 하한을 올리지 않는다. 0은 아직 아무도 시각을 읽지 않은 것이다.
  readonly floor: () => number;
  // 맡겼다는 답을 본체가 받았다는 근거가 없는 부탁(dispatch/tool-calls.ts).
  readonly unheard: () => readonly string[];
  // 기록 한 줄. 갈래 이름뿐이다(글과 job_id 없음). 던져도 무시한다.
  readonly observe?: (note: BlockedNoticeNote) => void;
};

// step: 계정이 없어 새로 냈는가(notice), 끝맺지 못한 말에 새로 냈는가(interrupted), 이미 등록한 것을 이어 물었는가(resume).
export interface BlockedNoticeNote {
  readonly step: "notice" | "interrupted" | "resume";
  readonly outcome: ReplyOutcome["kind"];
  readonly reason: string;
}

export interface BlockedNotice {
  // 기다리는 관리자의 말에 안내를 낸다. 등록까지 마치고 돌아오며, 현관의 답은 기다리지 않는다.
  notice(hold: AccountHold): void;
  // 세션 박자의 뒤에 한 번 부른다. 끝맺지 못한 말에 안내를 내고, 이어 물을 안내를 부른다.
  beat(): void;
  // 새로 부르지 않게 하고 도는 일이 끝나기를 기다린다.
  stop(): Promise<void>;
}

export function createBlockedNotice(deps: BlockedNoticeDeps): BlockedNotice {
  const replies = createReplyCandidates({ ...deps, reads: deps.ledger.peekReplyReads() });
  let stopped = false;
  // 지금 박자의 번호. beat가 끝날 때 오른다.
  let round = 1;
  // 갈래마다, 입력마다 답을 기다리는 일.
  const flying = { notice: new Map<string, Promise<void>>(), interrupted: new Map<string, Promise<void>>(), resume: new Map<string, Promise<void>>() };
  // 이 프로세스에서 더 볼 필요가 없는 입력. 확정 여부는 장부에 없어 다시 뜬 감독은 한 번씩 다시 묻는다.
  const settled = new Set<string>();
  const waits = new Map<string, { readonly delay: number; readonly due: number }>();

  const ready = (inputJobId: string) => !settled.has(inputJobId) && !Object.values(flying).some((asked) => asked.has(inputJobId)) && (waits.get(inputJobId)?.due ?? 0) <= round;
  // at에 열려 있고 이 박자가 차례인 안내. 만료가 가까운 차례다. 읽지 못하면 없는 것으로 보고 다음 박자에 다시 본다.
  function dueAt(at: number): string[] {
    const open = deps.ledger.peekOpenNotices({ sender: FRONT_DOOR, at });
    return open.known ? open.value.filter(ready) : [];
  }
  // 이 박자에 이어 물을 안내. 내지 못할 때거나 시각을 모르면 없다.
  function resumable(): string[] {
    const floor = deps.floor();
    // 이어 물을 것이 없는 감독은 접수 문도 보지 않는다: 문의 읽기가 실패하면 감독이 끝나는데, 안내를 낸 적 없는 감독에 그 읽기를 더할 까닭이 없다.
    if (floor === 0 || dueAt(floor).length === 0 || !replyReady(deps)) return [];
    let at: number;
    try {
      at = deps.now();
    } catch {
      return [];
    }
    return Number.isSafeInteger(at) && at > 0 ? dueAt(at) : [];
  }

  // 끝맺지 못한 말의 안내. 읽지 못하면 내지 않고 다음 박자에 다시 본다. 시계는 읽지 않고 하한만 쓴다: 만료는 등록이 다시 본다.
  function interrupted(): void {
    const at = deps.floor();
    if (at === 0) return;
    const read = deps.ledger.peekInterruptedInput({ sender: FRONT_DOOR, at, withinMs: INTERRUPTED_WITHIN_MS, fixedDigests: FAILED_DIGESTS, unheardRefs: deps.unheard(), isStart });
    if (!read.known || read.value === null || !ready(read.value.inputJobId) || !replyReady(deps)) return;
    const text = interruptedText(read.value.published);
    call("interrupted", [read.value.inputJobId], (inputJobId) => replies.answer({ inputJobId, callKey: { producer: "tool", key: inputJobId }, text }));
  }

  // inputs의 앞에서부터 그 갈래의 자리가 찰 때까지 부른다.
  function call(step: BlockedNoticeNote["step"], inputs: readonly string[], ask: (inputJobId: string) => Promise<ReplyOutcome>): void {
    const mine = flying[step];
    const rest = inputs.values();
    const fill = (): void => {
      while (!stopped && mine.size < NOTICE_MAX) {
        const next = rest.next();
        if (next.done === true) return;
        if (ready(next.value)) start(next.value);
      }
    };
    const start = (inputJobId: string): void => {
      const done = ask(inputJobId)
        .catch((): ReplyOutcome => ({ kind: "unknown", stage: "ledger" }))
        .then((outcome) => {
          mine.delete(inputJobId);
          if (replyFinished(outcome)) {
            settled.add(inputJobId);
            waits.delete(inputJobId);
          } else {
            const delay = Math.min((waits.get(inputJobId)?.delay ?? 0.5) * 2, NOTICE_BACKOFF_MAX_BEATS);
            // 답은 보통 beat가 끝난 뒤에 오고 그때 round는 이미 다음 박자다.
            waits.set(inputJobId, { delay, due: round + delay - 1 });
          }
          try {
            deps.observe?.({ step, outcome: outcome.kind, reason: replyReason(outcome) });
          } catch {
            // 기록 실패는 일에 영향을 주지 않는다.
          }
          // 목록을 고른 뒤 만료된 안내는 현관에 묻지 않고 거둔다. 그 자리를 바로 넘기지 않으면 만료가 가까운 뒤의 것이 이 박자를 놓친다.
          // 새 안내에는 하지 않는다: 부르는 것이 곧 등록이라, 보낼 수 없는 동안 기다리는 말을 모두 글 없이 닫는다.
          if (step === "resume" && outcome.kind === "withheld") fill();
        });
      mine.set(inputJobId, done);
    };
    fill();
  }

  return {
    notice(hold) {
      if (stopped || !replyReady(deps)) return;
      const text = noticeText(hold, deps.now());
      if (text === null) return;
      const waiting = deps.ledger.peekNoticeInputs({ sender: FRONT_DOOR });
      if (!waiting.known) return;
      call("notice", waiting.value, (inputJobId) => replies.answer({ inputJobId, callKey: { producer: "tool", key: inputJobId }, text }));
    },
    beat() {
      if (!stopped) interrupted();
      // 자리가 없으면 목록도 보지 않는다. 시계를 읽는 것만으로 모두가 쓰는 하한이 올라, 벽시계가 튄 순간이면 다른 말이 만료로 읽힌다.
      if (!stopped && flying.resume.size < NOTICE_MAX) call("resume", resumable(), (inputJobId) => replies.resume({ producer: "tool", key: inputJobId }));
      round += 1;
    },
    async stop() {
      stopped = true;
      await Promise.all(Object.values(flying).flatMap((asked) => [...asked.values()]));
    },
  };
}
