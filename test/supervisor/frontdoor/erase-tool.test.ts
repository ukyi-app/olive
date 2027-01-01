// 지우기 확인을 부탁하는 도구(erase-tool.ts)와 그 잇기 조각. 장부와 세션 문맥은 실제 장부의 것이고 현관 링크만 대역이다.
// 답의 뜻은 계약 src/contract/v2.md "확인 카드"에서 왔다: shown은 확인 글을 보내기로 적었다는 확정이고 그 밖은 답이 아니다.
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ERASE_CONFIRM_DIGEST, FRONTDOOR_CONTRACT, type JobStatus } from "../../../src/contract/v2/index.ts";
import type { Ledger } from "../../../src/ledger/index.ts";
import type { ToolCallFacts } from "../../../src/supervisor/dispatch/tool-calls.ts";
import type { AskForgetAnswer, AskForgetRefusal } from "../../../src/supervisor/frontdoor/erase-tool.ts";
import type { FrontDoorLink } from "../../../src/supervisor/frontdoor/link.ts";
import { PUBLICATION_HOLD_MS } from "../../../src/supervisor/frontdoor/publication-tool.ts";
import { createEraseWiring } from "../../../src/supervisor/runtime/erase-tool-wiring.ts";
import { beginSession, digest, id, must, NOW, open, ready, tempPath } from "../../ledger/helpers.ts";

const SHOWN: JobStatus = { state: "confirmed", result: { outcome: "shown" } };
const REFUSED: JobStatus = { state: "confirmed", result: { outcome: "refused" } };
const REPLY_WAIT_MS = 25_000;
const OK: AskForgetAnswer = { outcome: "ok", tool: "ask_forget" };
const UNKNOWN: AskForgetAnswer = { outcome: "unknown", tool: "ask_forget" };
const refused = (reason: AskForgetRefusal, field: string | null = null): AskForgetAnswer => ({ outcome: "refused", tool: "ask_forget", reason, field });

// 한 세션에 말 둘을 넣었고 지금 말은 뒤의 것이다.
function world() {
  const time = { at: NOW, mono: 5_000 };
  const real = ready(open(tempPath(), { clock: () => time.at }));
  const words = [0, 1].map(() => {
    const word = { jobId: id(), ref: `source-store/${id()}`, expiresAt: NOW + 3_600_000 };
    must(real.applyFrontDoorInput({ sender: "front-door", jobId: word.jobId, requestDigest: digest(word.jobId), stopGeneration: 0, source: "admin", sourceRef: { ref: word.ref, digest: digest("원문"), expiresAt: word.expiresAt }, now: NOW }));
    return word;
  });
  const [before, now] = words as [(typeof words)[number], (typeof words)[number]];
  const { sessionId, runId } = beginSession(real);
  must(real.setProcessedSeq({ sessionId, processedSeq: 2 }));
  const live = real.liveSession();
  if (!live.known || live.value === null) throw new Error("세션 없음");
  const { generation } = live.value;

  const calls: string[] = [];
  // unread는 읽지 못하는 장부 함수, written은 부탁을 장부에 적은 직후에 부른다.
  const hooks = { unread: "", written: () => {} };
  const ledger = new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(name));
        if (name === hooks.unread) return { known: false, reason: "io_error" };
        const result = value.apply(target, args);
        if (name === "recordFrontDoorOutput") hooks.written();
        return result;
      };
    },
  }) as Ledger;
  const key = generateKeyPairSync("ed25519").privateKey;
  const [sent, asked]: [object[], string[]] = [[], []];
  const front = { send: (): JobStatus | null => SHOWN, lookup: (): JobStatus | null => null };
  const reply = (status: JobStatus | null) => (status === null ? { answered: false, cause: "timeout" } : { answered: true, status });
  const link = {
    async sendOutput(job: { action: string; request_digest: string }, body: object) {
      // 계약이 받지 않는 본문이면 여기서 던진다.
      const { header } = FRONTDOOR_CONTRACT.seal({ sender: "supervisor", recipient: "front-door", action: job.action, request_id: id(), issued_at: NOW, nonce: randomBytes(16).toString("hex"), body }, key);
      expect([header.action, header.body_digest]).toEqual(["approval_card_request", job.request_digest]);
      sent.push(body);
      return reply(front.send());
    },
    async lookupJob(job: { job_id: string }) {
      asked.push(job.job_id);
      return reply(front.lookup());
    },
  } as unknown as FrontDoorLink;
  const { ask_forget: handler } = createEraseWiring({
    ledger,
    outputs: { ledger, gate: { intakeOpen: () => true, stopGeneration: () => 0 }, current: () => link, now: () => time.at, random: { bytes: (n) => new Uint8Array(randomBytes(n)) } },
    replyWaitMs: REPLY_WAIT_MS,
    monoNow: () => time.mono,
  });
  const facts = (over: Partial<ToolCallFacts> = {}): ToolCallFacts => ({ runId, session: { id: sessionId, generation }, inputJobId: now.jobId, callId: id(), receivedAt: NOW, ...over });
  const forgetBefore = () => void must(real.applyFrontDoorForget({ sender: "front-door", jobId: id(), requestDigest: digest("잊기"), sourceRef: before.ref, now: NOW }));
  return { real, time, before, now, calls, hooks, sent, asked, front, facts, forgetBefore, call: (args: unknown = {}, given = facts(), waitedMs = 0) => handler(given, args, waitedMs, () => true) };
}
type World = ReturnType<typeof world>;
const writes = (w: World) => w.calls.filter((name) => !/^(read|peek|list|live|queueView|runEpoch|frontDoorInputSource)/.test(name));
const untouched = (w: World) => expect([writes(w), w.sent, w.asked]).toEqual([[], [], []]);

test("부탁에는 지워 달라고 한 입력과 고정 값만 싣고 지울 말은 싣지 않는다. 현관이 확인 글을 보내기로 적었다고 답하면 ok다", async () => {
  const w = world();
  const facts = w.facts();
  expect(await w.call({}, facts)).toEqual(OK);
  expect(w.sent).toEqual([{ job_id: facts.callId, input_job_id: w.now.jobId, candidate_digest: ERASE_CONFIRM_DIGEST, stop_generation: 0, execution_generation: 1 }]);
  expect([writes(w), w.asked]).toEqual([["recordFrontDoorOutput"], []]);
  expect(JSON.stringify(w.sent)).not.toContain(w.before.jobId);
});

test("현관의 답 가운데 shown만 ok다. 답을 잃으면 같은 작업을 한 번 묻고, 다시 싣지 않는다", async () => {
  for (const [label, send, lookup, expected, asked] of [
    ["거절", REFUSED, null, refused("front_door_refused"), 0],
    ["확정 전", { state: "pending" }, null, UNKNOWN, 0],
    ["모르는 작업", { state: "unknown" }, null, UNKNOWN, 0],
    ["답을 잃고 물어 shown", null, SHOWN, OK, 1],
    ["답을 잃고 물어 거절", null, REFUSED, refused("front_door_refused"), 1],
    ["답을 잃고 현관도 모름", null, { state: "unknown" }, UNKNOWN, 1],
    ["답을 모두 잃음", null, null, UNKNOWN, 1],
  ] as [string, JobStatus | null, JobStatus | null, AskForgetAnswer, number][]) {
    const w = world();
    w.front.send = () => send;
    w.front.lookup = () => lookup;
    expect([label, await w.call(), w.sent.length, w.asked.length]).toEqual([label, expected, 1, asked]);
  }
});

test("인자에 칸이 하나라도 있으면 거절하고 장부 쓰기와 송신이 0번이다", async () => {
  const w = world();
  for (const field of ["text", "ref", "input_job_id", "target", "candidate_digest"]) expect(await w.call({ [field]: w.before.jobId })).toEqual(refused("unknown_field", field));
  for (const args of ["잊어 줘", null, [w.before.jobId]]) expect(await w.call(args)).toEqual(refused("unknown_field"));
  untouched(w);
});

test("지금 말의 호출이 아니거나 정지했거나 입력이 닫혔으면 장부 쓰기와 송신이 0번이다. 읽지 못하면 모름이다", async () => {
  const cases: [string, (w: World) => Partial<ToolCallFacts> | void, AskForgetAnswer][] = [
    ["입력 없는 호출", () => ({ inputJobId: null }), refused("not_own_input")],
    ["앞말의 호출", (w) => ({ inputJobId: w.before.jobId }), refused("not_own_input")],
    ["다른 세션", () => ({ session: { id: id(), generation: 1 } }), refused("session_retired")],
    ["정지", (w) => void must(w.real.applyStop({ generation: 1, stopped: true, now: NOW })), refused("stopped")],
    ["만료", (w) => void (w.time.at = w.now.expiresAt), refused("input_closed")],
    ["같은 세션의 앞말을 잊음", (w) => w.forgetBefore(), refused("input_closed")],
    ["잊었는지 읽지 못함", (w) => void (w.hooks.unread = "peekForgottenBesideStrict"), UNKNOWN],
    ["입력을 읽지 못함", (w) => void (w.hooks.unread = "frontDoorInputSource"), UNKNOWN],
  ];
  for (const [label, prepare, expected] of cases) {
    const w = world();
    const over = prepare(w) ?? {};
    expect([label, await w.call({}, w.facts(over))]).toEqual([label, expected]);
    untouched(w);
  }
});

test("장부에 적는 사이 입력이 닫히면 싣지 않는다", async () => {
  const w = world();
  w.hooks.written = w.forgetBefore;
  expect(await w.call()).toEqual(refused("input_closed"));
  expect([w.sent, w.asked]).toEqual([[], []]);
});

test("같은 호출이 다시 와도 같은 작업의 같은 본문이고, 다른 호출은 다른 작업이다", async () => {
  const w = world();
  const facts = w.facts();
  expect([await w.call({}, facts), await w.call({}, facts)]).toEqual([OK, OK]);
  expect(w.sent[1]).toEqual(w.sent[0]!);
  const other = w.facts();
  expect(await w.call({}, other)).toEqual(OK);
  expect(w.sent[2]).toEqual({ ...w.sent[0], job_id: other.callId });
});

test("현관의 답을 끝까지 기다릴 시간이 없으면 싣지 않고, 기다림은 상한을 넘지 않는다", async () => {
  for (const [waited, sent, asked] of [[0, 1, 1], [6_001, 1, 0], [31_000, 1, 0], [31_001, 0, 0]] as const) {
    const w = world();
    const from = w.time.mono;
    w.front.send = w.front.lookup = () => ((w.time.mono += REPLY_WAIT_MS), null);
    expect(await w.call({}, undefined, waited)).toEqual(UNKNOWN);
    expect([waited, w.sent.length, w.asked.length, writes(w).length]).toEqual([waited, sent, asked, sent]);
    expect(waited + w.time.mono - from).toBeLessThanOrEqual(PUBLICATION_HOLD_MS);
  }
  const broken = world();
  broken.time.mono = Number.NaN;
  expect(await broken.call()).toEqual(UNKNOWN);
  untouched(broken);
});
