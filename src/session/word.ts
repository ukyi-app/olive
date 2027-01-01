// 본체에 마지막으로 넣은 말 하나에 온 도구 호출의 기억. 그 턴이 실패했을 때 사람에게 글을 더 내야 하는지 정한다(input.ts).
// - 답과 남은 일을 수가 아니라 일어난 차례로 적는다: 게시되지 않은 답을 지우면 그 답이 덮었던 남은 일이 저절로 되살아난다.
// - 남은 일을 만드는 것은 감독의 답뿐이다. 게시의 부탁만 답을 받지 못했어도 남긴다: 이미 올라갔을 수 있다.
// - 여기 없는 도구는 세지 않는다. 답을 다 한 뒤 곁다리로 부른 도구에서 턴이 실패해도 군더더기 글이 나가지 않는다.
// - 인자와 답에서는 작업의 ref와 정한 이름만 남긴다. 답 글은 연결기의 실패 글인지 견주기만 한다.
// - 연결기의 실패 글이 실어 보낸 까닭의 이름은 그 답과 상관없이 기억한다: 글을 거절한 감독도 까닭은 받는다.
import { ASK_FORGET_TOOL, notPosted, type ToolReply } from "./tool-wire.ts";
import { FAILURE_NOTICES, TURN_FAILURE_FIELD } from "./turn-report.ts";

// 사람이 아직 듣지 못한 것. silent는 답이 됐을 수 있는 글이 하나도 없다는 뜻이다.
export type Unheard = "silent" | "work" | "publication";

// worker_result의 거절 가운데 그 작업에서 더 받을 것이 없는 이름. 그 밖의 거절과 모름 뒤에는 결과가 아직 올 수 있다.
const RESULT_OVER: readonly string[] = ["result_check_failed", "result_expired"];
// 그 거절 가운데 결과가 아직이라는 이름.
const NOT_YET: readonly string[] = ["result_not_ready", "result_cleanup_pending"];
// cancel_worker의 거절 가운데 이미 끝난 작업이라는 이름.
const NOTHING_TO_CANCEL = "already_ended";
// start_worker의 거절 가운데 이미 맡긴 작업을 이어서 물으라는 이름.
const ALREADY_STARTED = "retry_conflict";

function record(bytes: Uint8Array): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class Word {
  private clock = 0;
  // 답이 됐을 수 있는 답 글의 차례와, 그것이 연결기의 실패 글인지.
  private readonly replies = new Map<number, boolean>();
  private readonly publications = new Set<number>();
  // 맡긴 작업의 ref와, 더 받을 것이 없는지.
  private readonly works = new Map<string, boolean>();
  // 맡긴 작업에 거둘 것이 없다는 거절을 들은 차례. 끝났다는 확인이 결과의 보고보다 먼저 오면 그렇다.
  private readonly uncancelled = new Map<string, number>();
  // 작업의 끝을 마지막으로 안 차례.
  private learned = 0;
  // 답 글에 실려 감독으로 간 까닭의 이름.
  private readonly named = new Set<unknown>();

  // 이 까닭을 이미 감독에 실었는가.
  carried(error: string): boolean {
    return this.named.has(error);
  }

  // 실패하면 글을 내야 하는 까닭. 연결기의 실패 글이 나갔으면 사람은 이미 들었으므로 없다.
  unheard(): Unheard | null {
    if (this.replies.size === 0) return "silent";
    if ([...this.replies.values()].includes(true)) return null;
    const told = Math.max(...this.replies.keys());
    if (![...this.works.values()].includes(false) && told > Math.max(this.learned, ...this.publications)) return null;
    return this.publications.size > 0 ? "publication" : "work";
  }

  // 본체의 호출 하나가 왔다. 돌려주는 함수에 그 호출의 끝을 알린다. sent가 false면 감독이 받지 못한 것이 확실하다.
  call(name: string, args: Uint8Array): (sent: boolean, reply: ToolReply) => void {
    const at = ++this.clock;
    // 부른 쪽이 보낸 뒤 인자를 0으로 채우므로 지금 읽는다.
    const { text, ref, [TURN_FAILURE_FIELD]: named } = record(args);
    if (name === "request_reply") this.named.add(named);
    if (name === "request_reply") this.replies.set(at, (Object.values(FAILURE_NOTICES) as unknown[]).includes(text));
    // 확인 글이 그 말의 답이다.
    if (name === ASK_FORGET_TOOL.name) this.replies.set(at, false);
    if (name === "request_publication") this.publications.add(at);
    return (sent, reply) => {
      if (!sent) this.named.delete(named);
      if (!sent || notPosted(name, reply)) {
        this.replies.delete(at);
        this.publications.delete(at);
      } else if (reply.kind === "result") this.answered(at, name, ref, record(reply.value));
    };
  }

  private answered(at: number, name: string, asked: unknown, { outcome, reason, ref }: Readonly<Record<string, unknown>>): void {
    const ok = outcome === "ok";
    if (name === "start_worker") {
      if ((ok || reason === ALREADY_STARTED) && typeof ref === "string" && !this.works.has(ref)) this.works.set(ref, false);
    } else if (typeof asked !== "string") return;
    else if (name === "worker_result") {
      // 본체의 지시(src/body/config.ts의 already_ended)는 거둘 것이 없다는 거절 뒤 한 번 더 묻고, 그래도 아직이면 그것으로 답하라고 한다.
      const last = NOT_YET.includes(reason as string) && at > (this.uncancelled.get(asked) ?? Infinity);
      if (ok || RESULT_OVER.includes(reason as string) || last) this.over(asked);
    } else if (name === "cancel_worker" && this.works.has(asked)) {
      if (ok) this.over(asked);
      else if (reason === NOTHING_TO_CANCEL) this.uncancelled.set(asked, ++this.clock);
    }
  }

  // 이미 끝난 것을 안 작업이면 그대로다: 답한 결과를 다시 물었다고 남은 일이 되지 않는다.
  private over(ref: string): void {
    if (this.works.get(ref) === true) return;
    this.works.set(ref, true);
    this.learned = ++this.clock;
  }
}
