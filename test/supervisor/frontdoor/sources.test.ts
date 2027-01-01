// 감독의 입력 원문 요청기(src/supervisor/frontdoor/sources.ts, D-232)의 인수 시험. 실제 장부(같은 SQLite 닫고 다시 열기 포함)와 실제
// 현관 링크 위에서, 시험이 현관 노릇을 하며 조각을 답한다. 시험 소비자는 합성 원문 한 건을 기대 바이트와 대조한 뒤 지운다(원문을 두지 않는다).
// 운영 호출처가 없다는 것(기동·복원·입력 접수에서 부르지 않음)도 여기서 고정한다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { digestOf } from "../../../src/contract/v1/index.ts";
import { signUnchecked } from "../../../src/contract/v2/contract.ts";
import { CONTRACT, type Envelope, FRONTDOOR_CONTRACT, limits, type SourceChunkReply, type SourceFetch, sourceDigestOf, sourcePieceOf } from "../../../src/contract/v2/index.ts";
import type { Header } from "../../../src/contract/v2/header.ts";
import { type FrontDoorInputSource, type Ledger, loadMigrations } from "../../../src/ledger/index.ts";
import { ledgerAnswers } from "../../../src/supervisor/frontdoor/answers.ts";
import { ledgerEffects } from "../../../src/supervisor/frontdoor/effects.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink, type SourcePieceOutcome } from "../../../src/supervisor/frontdoor/link.ts";
import { createSourceReader, SOURCE_ASSEMBLY_BUDGET_MS, type SourceRead } from "../../../src/supervisor/frontdoor/sources.ts";
import { list, readText } from "../../files.ts";
import { FULL_SOURCE } from "../../contract/v2/cases-sources.ts";
import { SOURCE_CONTENT } from "../../contract/v2/cases-inputs.ts";
import { digest, NOW, open, ready, tempDir, tempPath } from "../../ledger/helpers.ts";

const POLICY = "policy-7";
const HOUR = 3_600_000;
const FRONT = generateKeyPairSync("ed25519");
const SUPERVISOR = generateKeyPairSync("ed25519");
const CHUNK = limits.SOURCE_CHUNK_MAX_BYTES;
const uuid = () => crypto.randomUUID();

// ---- 시험 세계: 장부 하나, 현관 연결 하나(바꿀 수 있음), 접수 문, 경과 시간 ----

type Responder = (fetch: Envelope, world: World) => Envelope | undefined | Promise<Envelope | undefined>;

interface World {
  path: string;
  ledger: Ledger;
  now: number;
  intakeOpen: boolean;
  // 지금의 접수 허가(열려 있을 때). 닫혔다 다시 열린 접수는 새 객체다.
  permit: object;
  // 장부 시계가 다음에 낼 값들(비면 now). 한 읽기 단위로 시각을 바꾸는 시험이 쓴다.
  clockQueue: number[];
  elapsed: number;
  current: FrontDoorLink | undefined;
  // 감독이 실은 봉투 전부(연결마다 따로 세지 않는다).
  sent: Envelope[];
}

function world(path = tempPath(), migrations?: ReturnType<typeof loadMigrations>): World {
  const w = { path, now: NOW, intakeOpen: true, permit: {}, clockQueue: [], elapsed: 0, current: undefined, sent: [] } as unknown as World;
  w.ledger = ready(open(path, { clock: () => ledgerClock(w), ...(migrations ? { migrations } : {}) }));
  return w;
}

const ledgerClock = (w: World): number => w.clockQueue.shift() ?? w.now;

function reopen(w: World): void {
  w.ledger.close();
  w.ledger = ready(open(w.path, { clock: () => ledgerClock(w) }));
}

// 현관이 봉한 봉투. 꼴이 틀린 답은 seal이 만들지 않으므로 검사 없이 서명한다.
function fromFront(w: World, action: string, body: unknown, checked = true): Envelope {
  const input = { sender: "front-door", recipient: "supervisor", action, request_id: uuid(), issued_at: w.now, nonce: randomBytes(16).toString("hex"), body } as const;
  if (checked) return FRONTDOOR_CONTRACT.seal(input, FRONT.privateKey);
  const header = { contract: CONTRACT, sender: input.sender, recipient: input.recipient, action, request_id: input.request_id, body_digest: digestOf(body), issued_at: w.now, expires_at: w.now + 30_000, nonce: input.nonce } as Header;
  return signUnchecked(header, body, FRONT.privateKey);
}

const askedOf = (fetch: Envelope) => fetch.body as SourceFetch;
const reply = (w: World, fetch: Envelope, piece: unknown, over: Record<string, unknown> = {}, checked = true) =>
  fromFront(w, "source_chunk", { in_reply_to: fetch.header.request_id, ...askedOf(fetch), piece, ...over }, checked);
// 정직한 현관: 위치가 원문 안이면 그 조각, 밖이면 unavailable.
const serve = (content: Uint8Array): Responder => (fetch, w) => {
  const at = askedOf(fetch).offset;
  return reply(w, fetch, at < content.length ? sourcePieceOf(content, at) : { state: "unavailable" });
};

// 새 현관 연결 하나를 맺어 지금 연결로 둔다. 감독이 원문을 물으면 responder의 답을 같은 연결로 돌려준다. 기다림은 40ms로 줄인다
// (timer를 주면 그것이 기다림을 정한다).
type Timer = (ms: number, fire: () => void) => () => void;
const fastTimer: Timer = (_ms, fire) => {
  const timer = setTimeout(fire, 40);
  return () => clearTimeout(timer);
};
async function connect(w: World, responder: Responder = () => undefined, timer: Timer = fastTimer): Promise<FrontDoorLink> {
  const link: FrontDoorLink = createFrontDoorLink({
    now: () => w.now,
    frontDoorKey: () => FRONT.publicKey,
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, SUPERVISOR.privateKey),
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
    policyRevision: POLICY,
    authority: () => ({ intakeOpen: w.intakeOpen, generations: { stop: { known: true, current: 0, prepared: null }, execution: { known: true, current: 1, prepared: null } } }),
    nonces: createNonceBook(() => w.now),
    send: (envelope) => {
      w.sent.push(envelope);
      if (envelope.header.action !== "source_fetch") return;
      queueMicrotask(async () => {
        const answer = await responder(envelope, w);
        if (answer !== undefined) await link.receive(answer);
      });
    },
    answers: ledgerAnswers(w.ledger),
    effects: ledgerEffects(w.ledger, () => w.now),
    setTimer: timer,
    replyWaitMs: 25_000,
  });
  expect(await link.receive(fromFront(w, "handshake", { policy_revision: POLICY }))).toEqual({ kind: "handshake", state: "agreed", replied: true });
  w.current = link;
  return link;
}

// 서명한 입력 제출을 지금 연결로 받는다(실제 처리기가 장부에 적는다).
async function submit(w: World, content: Uint8Array, over: { expiresAt?: number; jobId?: string; digest?: string } = {}) {
  const jobId = over.jobId ?? uuid();
  const ref = `originals/${uuid()}`;
  const expiresAt = over.expiresAt ?? w.now + HOUR;
  const envelope = fromFront(w, "input_submit", { job_id: jobId, stop_generation: 0, source: "admin", source_ref: { ref, digest: over.digest ?? sourceDigestOf(content), expires_at: expiresAt } });
  const inbound = await w.current!.receive(envelope);
  return { jobId, ref, expiresAt, requestDigest: envelope.header.body_digest, inbound };
}

const readerOf = (w: World, ledger: Pick<Ledger, "frontDoorInputSource"> = w.ledger) =>
  createSourceReader({ ledger, link: () => w.current, intakePermit: () => (w.intakeOpen ? w.permit : null), elapsed: () => w.elapsed });
const fetches = (w: World) => w.sent.filter((e) => e.header.action === "source_fetch").map((e) => askedOf(e).offset);

// 시험 소비자: 합성 한 건을 기대 바이트와 대조하고 지운다. 결과의 종류만 돌려준다.
// 부른 쪽이 받은 원문 바이트 수(complete가 아니면 0).
const deliveredBytes = (result: SourceRead): number => (result.kind === "complete" ? result.bytes.length : 0);

function consume(result: SourceRead, expected: Uint8Array): string {
  if (result.kind !== "complete") return result.kind === "unknown" ? `unknown:${result.cause}` : result.kind === "rejected" ? `rejected:${result.fault}` : result.kind;
  const same = result.bytes.length === expected.length && result.bytes.every((b, i) => b === expected[i]);
  result.bytes.fill(0);
  return same ? "complete" : "complete_but_different";
}

// ---- 인수 ----

test("두 조각: 상한 크기(65,536바이트) 원문을 0과 32,768에서 묻고, 세 바이트 글자가 경계를 걸쳐도 이어 붙인 바이트가 원문이다. 짧은 B-F05는 한 조각이다", async () => {
  const w = world();
  await connect(w, serve(FULL_SOURCE));
  const full = await submit(w, FULL_SOURCE);
  expect(full.inbound).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "queued" } }, sent: true });
  expect(consume(await readerOf(w).read(full.jobId), FULL_SOURCE)).toBe("complete");
  expect(fetches(w)).toEqual([0, CHUNK]);
  // 감독이 실은 묻기는 현관 쪽 검증기도 받는다(네 칸만, 세대 없음).
  for (const fetch of w.sent.filter((e) => e.header.action === "source_fetch")) {
    expect(Object.keys(fetch.body as object).sort()).toEqual(["input_job_id", "offset", "source_digest", "source_ref"]);
    expect(askedOf(fetch)).toMatchObject({ input_job_id: full.jobId, source_ref: full.ref, source_digest: sourceDigestOf(FULL_SOURCE) });
  }

  const short = world();
  await connect(short, serve(SOURCE_CONTENT));
  const one = await submit(short, SOURCE_CONTENT);
  expect(consume(await readerOf(short).read(one.jobId), SOURCE_CONTENT)).toBe("complete");
  expect(fetches(short)).toEqual([0]);
});

test("잘못된 답: 다른 위치·지문·입력, 덜 찬 끝 아닌 조각, last 칸은 링크가 거절해 기다림을 채우지 않는다. 같은 위치를 새 요청으로 세 번 물은 뒤 모름이고 전달은 0이다", async () => {
  const bad: [string, Responder][] = [
    ["다른 위치", (f, w) => reply(w, f, sourcePieceOf(FULL_SOURCE, CHUNK), { offset: CHUNK })],
    ["다른 지문", (f, w) => reply(w, f, sourcePieceOf(SOURCE_CONTENT, 0), { source_digest: "e".repeat(64) })],
    ["다른 입력", (f, w) => reply(w, f, sourcePieceOf(SOURCE_CONTENT, 0), { input_job_id: uuid() })],
    ["덜 찬 조각", (f, w) => reply(w, f, { state: "chunk", total: 65_536, chunk_b64url: Buffer.from(FULL_SOURCE.subarray(0, 100)).toString("base64url") }, {}, false)],
    ["last 칸", (f, w) => reply(w, f, { ...sourcePieceOf(FULL_SOURCE, 0), last: false }, {}, false)],
  ];
  for (const [name, responder] of bad) {
    const w = world();
    await connect(w, responder);
    const input = await submit(w, FULL_SOURCE);
    expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE), name).toBe("unknown:timeout");
    expect(fetches(w), name).toEqual([0, 0, 0]);
    const ids = w.sent.filter((e) => e.header.action === "source_fetch").map((e) => e.header.request_id);
    expect(new Set(ids).size, name).toBe(3);
  }
  // 끝에서의 줄 수 없음: 첫 조각 뒤 현관이 unavailable이면 그 원문을 쓰지 않는다.
  const w = world();
  await connect(w, (f, ww) => (askedOf(f).offset === 0 ? reply(ww, f, sourcePieceOf(FULL_SOURCE, 0)) : reply(ww, f, { state: "unavailable" })));
  const input = await submit(w, FULL_SOURCE);
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("unavailable");
});

test("시한: 답이 없으면 모름이다. 조립 예산(30초, 경과 시간)이나 부른 쪽 시한이 지나면 남은 조각을 묻지 않고, 취소도 모름이다", async () => {
  expect(SOURCE_ASSEMBLY_BUDGET_MS).toBe(30_000);
  const w = world();
  await connect(w, (f, ww) => {
    if (askedOf(f).offset === 0) {
      ww.elapsed = SOURCE_ASSEMBLY_BUDGET_MS;
      return reply(ww, f, sourcePieceOf(FULL_SOURCE, 0));
    }
    return undefined;
  });
  const input = await submit(w, FULL_SOURCE);
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("unknown:budget");
  expect(fetches(w)).toEqual([0]);

  w.elapsed = 0;
  w.sent.length = 0;
  await connect(w, (f, ww) => {
    ww.elapsed = 11;
    return reply(ww, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  expect(consume(await readerOf(w).read(input.jobId, { deadlineMs: 10 }), FULL_SOURCE)).toBe("unknown:budget");
  expect(fetches(w)).toEqual([0]);

  const controller = new AbortController();
  w.sent.length = 0;
  await connect(w, () => {
    controller.abort();
    return undefined;
  });
  expect(consume(await readerOf(w).read(input.jobId, { signal: controller.signal }), FULL_SOURCE)).toBe("unknown:cancelled");
  expect(fetches(w)).toEqual([0]);
});

test("중간 잊기·취소, 닫힌 접수, 재연결: 조각을 받은 뒤 장부의 지금 근거가 사라지거나 접수가 닫히거나 연결이 바뀌면 받은 바이트를 쓰지 않는다. 바뀐 연결에서는 0부터 다시 묻는다", async () => {
  const forgot = world();
  await connect(forgot, async (f, w) => {
    if (askedOf(f).offset === 0) {
      const ref = askedOf(f).source_ref;
      expect(w.ledger.applyFrontDoorForget({ sender: "front-door", jobId: uuid(), requestDigest: digest(`forget ${ref}`), sourceRef: ref, now: w.now })).toMatchObject({ ok: true });
    }
    return reply(w, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const a = await submit(forgot, FULL_SOURCE);
  expect(consume(await readerOf(forgot).read(a.jobId), FULL_SOURCE)).toBe("no_source");
  expect(fetches(forgot)).toEqual([0]);

  const cancelled = world();
  await connect(cancelled, async (f, w) => {
    w.ledger.applyFrontDoorCancel({ sender: "front-door", jobId: uuid(), requestDigest: digest("cancel"), inputJobId: askedOf(f).input_job_id, now: w.now });
    return reply(w, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const b = await submit(cancelled, FULL_SOURCE);
  expect(consume(await readerOf(cancelled).read(b.jobId), FULL_SOURCE)).toBe("no_source");

  const closing = world();
  await connect(closing, (f, w) => {
    w.intakeOpen = false;
    return reply(w, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const c = await submit(closing, FULL_SOURCE);
  expect(consume(await readerOf(closing).read(c.jobId), FULL_SOURCE)).toBe("unknown:intake_closed");
  expect(fetches(closing)).toEqual([0]);
  // 닫힌 접수에서는 묻지도 않는다.
  closing.sent.length = 0;
  expect(consume(await readerOf(closing).read(c.jobId), FULL_SOURCE)).toBe("unknown:intake_closed");
  expect(fetches(closing)).toEqual([]);

  const moving = world();
  let second: FrontDoorLink | undefined;
  const first = await connect(moving, async (f, w) => {
    // 첫 조각의 답을 싣기 전에 연결이 바뀐다: 옛 연결의 기다림은 disconnected로 끝나고 그 답은 닿지 않는다.
    second = await connect(w, serve(FULL_SOURCE));
    first.close();
    return reply(w, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const d = await submit(moving, FULL_SOURCE);
  expect(consume(await readerOf(moving).read(d.jobId), FULL_SOURCE)).toBe("unknown:link_changed");
  expect(fetches(moving)).toEqual([0]);
  expect(moving.current).toBe(second);
  moving.sent.length = 0;
  expect(consume(await readerOf(moving).read(d.jobId), FULL_SOURCE)).toBe("complete");
  expect(fetches(moving)).toEqual([0, CHUNK]);
});

test("만료: 원문 만료 2ms 전에는 조립하고, 1ms 전(장부 시계의 정밀도 1ms를 앞당기면 남은 수명 0)과 정각에는 묻지 않는다. 조립 도중 만료 정각이 되면 다 모은 바이트를 버린다", async () => {
  const w = world();
  await connect(w, serve(FULL_SOURCE));
  const input = await submit(w, FULL_SOURCE, { expiresAt: NOW + HOUR });
  w.now = input.expiresAt - 2;
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("complete");
  w.sent.length = 0;
  w.now = input.expiresAt - 1;
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("unknown:budget");
  expect(fetches(w)).toEqual([]);
  w.now = input.expiresAt;
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("no_source");
  expect(fetches(w)).toEqual([]);

  const late = world();
  await connect(late, (f, ww) => {
    if (askedOf(f).offset === CHUNK) ww.now = lateInput.expiresAt;
    return reply(ww, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const lateInput = await submit(late, FULL_SOURCE, { expiresAt: NOW + HOUR });
  late.now = lateInput.expiresAt - 2;
  expect(consume(await readerOf(late).read(lateInput.jobId), FULL_SOURCE)).toBe("no_source");
  expect(fetches(late)).toEqual([0, CHUNK]);
});

test("대기 기한: 조각의 기다림은 원문의 남은 수명(장부 시계)과 남은 예산 중 이른 쪽이다. 둘째 답이 오지 않으면 원문 만료 정각에 기다림이 끝나고 받은 조각을 버린다", async () => {
  const w = world();
  const timers: { ms: number; fire: () => void }[] = [];
  const record: Timer = (ms, fire) => {
    timers.push({ ms, fire });
    return () => {};
  };
  await connect(w, (f, ww) => (askedOf(f).offset === 0 ? reply(ww, f, sourcePieceOf(FULL_SOURCE, 0)) : undefined), record);
  const input = await submit(w, FULL_SOURCE);
  w.now = input.expiresAt - 2;
  const from = timers.length;
  let settled = false;
  const pending = readerOf(w)
    .read(input.jobId)
    .finally(() => {
      settled = true;
    });
  while (timers.length < from + 2) await Bun.sleep(1);
  // 장부 시각으로 2ms 남았고 정밀도 1ms를 앞당긴 남은 수명 1ms가 예산(30초)과 링크 상한(25초)보다 짧다.
  expect(timers.slice(from).map((t) => t.ms)).toEqual([1, 1]);
  expect(fetches(w)).toEqual([0, CHUNK]);
  await Bun.sleep(5);
  expect(settled).toBe(false);
  // 만료 정각에 둘째 기다림의 타이머가 끝난다: 다음 확인이 장부의 근거 없음을 보고, 첫 조각을 지운 채 끝낸다(새 묻기 없음).
  w.now = input.expiresAt;
  timers[from + 1]!.fire();
  const result = await pending;
  expect(consume(result, FULL_SOURCE)).toBe("no_source");
  expect(fetches(w)).toEqual([0, CHUNK]);

  // 예산 쪽이 이르면 그 값이다. 경과 시간이 예산에 닿으면 기다림이 끝나고 묻지 않는다.
  const b = world();
  const budgetTimers: { ms: number; fire: () => void }[] = [];
  await connect(b, () => undefined, (ms, fire) => {
    budgetTimers.push({ ms, fire });
    return () => {};
  });
  const other = await submit(b, FULL_SOURCE);
  const waiting = readerOf(b).read(other.jobId, { deadlineMs: 1_000 });
  while (budgetTimers.length < 1) await Bun.sleep(1);
  expect(budgetTimers.map((t) => t.ms)).toEqual([1_000]);
  b.elapsed = 1_000;
  budgetTimers[0]!.fire();
  expect(consume(await waiting, FULL_SOURCE)).toBe("unknown:budget");
  expect(fetches(b)).toEqual([0]);

  // 남은 시간이 0이면(소수 밀리초 예산) 1ms 요청도 만들지 않는다.
  const s = stubWorld((a) => piece(a, sourcePieceOf(SOURCE_CONTENT, 0)));
  expect(consume(await s.reader.read(s.inputJobId, { deadlineMs: 0.5 }), SOURCE_CONTENT)).toBe("unknown:budget");
  expect(s.calls()).toBe(0);
});

test("접수 허가 세대: 같은 링크에서 조각을 기다리는 사이 허가가 버려졌다 다시 나면(정지 뒤 풀림, 열림 값은 그대로 true) 예전 시도는 전달 0이고 새 시도는 위치 0부터 묻는다", async () => {
  const w = world();
  let renewed = false;
  await connect(w, (f, ww) => {
    if (!renewed) {
      renewed = true;
      ww.permit = {};
    }
    return reply(ww, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const input = await submit(w, FULL_SOURCE);
  const link = w.current;
  const first = await readerOf(w).read(input.jobId);
  expect(deliveredBytes(first)).toBe(0);
  expect(consume(first, FULL_SOURCE)).toBe("unknown:intake_closed");
  expect(fetches(w)).toEqual([0]);
  expect(w.current).toBe(link);
  w.sent.length = 0;
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("complete");
  expect(fetches(w)).toEqual([0, CHUNK]);
});

test("마지막 재확인: 답 직후 첫 장부 읽기는 만료 2ms 전, 다음 읽기는 만료 정각이면 다 모은 바이트를 내지 않는다(답 뒤 읽기 2회, 반환 바이트 0)", async () => {
  const w = world();
  let answered = false;
  let expiresAt = 0;
  await connect(w, (f, ww) => {
    answered = true;
    // 답 뒤 첫 장부 읽기(조회 전후로 시계를 두 번 읽는다)만 만료 2ms 전이고, 그 뒤는 만료 정각이다.
    ww.clockQueue.push(expiresAt - 2, expiresAt - 2);
    ww.now = expiresAt;
    return reply(ww, f, sourcePieceOf(SOURCE_CONTENT, askedOf(f).offset));
  });
  const input = await submit(w, SOURCE_CONTENT);
  expiresAt = input.expiresAt;
  let reads = 0;
  const counting: Pick<Ledger, "frontDoorInputSource"> = {
    frontDoorInputSource: (query) => {
      if (answered) reads += 1;
      return w.ledger.frontDoorInputSource(query);
    },
  };
  const result = await readerOf(w, counting).read(input.jobId);
  expect(reads).toBe(2);
  expect(deliveredBytes(result)).toBe(0);
  expect(consume(result, SOURCE_CONTENT)).toBe("no_source");
  expect(fetches(w)).toEqual([0]);
});

test("조회 뒤 시각: 장부를 읽는 데 걸린 시간은 원문 수명에서 빠진다. 수명 5ms에서 답 뒤 둘째 장부 읽기에 6ms가 걸리면(조회 안이든 돌아오는 길이든) 다음 위치를 묻지 않고, 한 조각 원문은 반환 바이트 0이다", async () => {
  // during: 장부 시계가 조회 전후로 다른 값(조회 안에서 시간이 흐름). after: 장부가 답한 뒤 시간이 흐름(장부 시각은 그대로).
  const cases = [
    ["during", FULL_SOURCE, "no_source"],
    ["after", FULL_SOURCE, "unknown:budget"],
    ["during", SOURCE_CONTENT, "no_source"],
    ["after", SOURCE_CONTENT, "unknown:budget"],
  ] as const;
  for (const [when, content, expected] of cases) {
    const w = world();
    let answered = false;
    await connect(w, (f, ww) => {
      answered = true;
      return reply(ww, f, sourcePieceOf(content, askedOf(f).offset));
    });
    const input = await submit(w, content, { expiresAt: w.now + 5 });
    let reads = 0;
    const slow: Pick<Ledger, "frontDoorInputSource"> = {
      frontDoorInputSource: (query) => {
        const second = answered && ++reads === 2;
        if (second && when === "during") {
          w.clockQueue.push(w.now);
          w.now += 6;
          w.elapsed += 6;
        }
        const read = w.ledger.frontDoorInputSource(query);
        if (second && when === "after") {
          w.now += 6;
          w.elapsed += 6;
        }
        return read;
      },
    };
    const result = await readerOf(w, slow).read(input.jobId);
    const label = `${when} ${content.length}`;
    expect(reads, label).toBe(2);
    expect(w.now - input.expiresAt, label).toBe(1);
    expect(fetches(w), label).toEqual([0]);
    expect(deliveredBytes(result), label).toBe(0);
    expect(consume(result, content), label).toBe(expected);
  }
});

test("정밀도: 장부 시각은 정수 밀리초라 실제 시각이 최대 1ms 늦다. 마지막 확인의 조회를 경과 4.8ms(장부 4ms)에 시작하고 반환 직전이 5.1ms면, 만료 5ms인 원문의 바이트를 내지 않는다(답 뒤 읽기 2회, 반환 바이트 0)", async () => {
  // 경과 시계와 장부 시계는 같은 기준에서 같은 속도로 흐르고, 장부는 그 값을 밀리초로 내려 읽는다(숫자는 NOW와 경과 0을 뺀 값).
  const w = world();
  const at = (elapsed: number) => {
    w.elapsed = elapsed;
    w.now = NOW + Math.floor(elapsed);
  };
  await connect(w, (f, ww) => {
    at(3.9);
    return reply(ww, f, sourcePieceOf(SOURCE_CONTENT, askedOf(f).offset));
  });
  const input = await submit(w, SOURCE_CONTENT, { expiresAt: NOW + 5 });
  at(0.9);
  let reads = 0;
  const ticking: Pick<Ledger, "frontDoorInputSource"> = {
    frontDoorInputSource: (query) => {
      const read = w.ledger.frontDoorInputSource(query);
      if (w.elapsed >= 3.9) {
        reads += 1;
        // 답 뒤 첫 확인은 4.8ms까지 걸리고, 마지막 확인의 장부 읽기(4.8ms, 장부 4ms)가 돌아오는 사이 5.1ms가 된다.
        at(reads === 1 ? 4.8 : 5.1);
      }
      return read;
    },
  };
  const result = await readerOf(w, ticking).read(input.jobId);
  expect(reads).toBe(2);
  expect(fetches(w)).toEqual([0]);
  expect(deliveredBytes(result)).toBe(0);
  expect(consume(result, SOURCE_CONTENT)).toBe("unknown:budget");
});

test("같은 시도의 재시도: 벽시각이 뒤로 가 장부 시각이 하한에 머물러도, 타임아웃 뒤 재시도는 앞서 정한 원문의 끝을 넘겨 기다리지 않는다(수명 5ms에서 기다림 4ms 한 번, 둘째 묻기 없음)", async () => {
  const w = world();
  const waits: [number, number][] = [];
  // 기다림이 끝나는 때 경과 시계가 그만큼 간다. 장부 시계(w.now)는 하한에 머문다.
  await connect(w, () => undefined, (ms, fire) => {
    waits.push([w.elapsed, ms]);
    setTimeout(() => {
      w.elapsed += ms;
      fire();
    }, 0);
    return () => {};
  });
  const input = await submit(w, SOURCE_CONTENT, { expiresAt: NOW + 5 });
  const result = await readerOf(w).read(input.jobId);
  expect(w.now).toBe(NOW);
  expect(waits).toEqual([[0, 4]]);
  expect(fetches(w)).toEqual([0]);
  expect(consume(result, SOURCE_CONTENT)).toBe("unknown:budget");
});

test("재개방: 서명된 제출을 queued로 받은 장부를 닫고 같은 SQLite를 다시 열면, request_digest로는 같은 작업 결과, 원문 digest로는 새 연결에서 조립이 성공한다. 같은 길이 한 바이트 변조와 바뀐 지문의 재제출로는 조립하지 않는다", async () => {
  const w = world();
  await connect(w, serve(SOURCE_CONTENT));
  const input = await submit(w, SOURCE_CONTENT);
  expect(input.requestDigest).not.toBe(sourceDigestOf(SOURCE_CONTENT));
  // 같은 ID·바뀐 지문의 재제출은 다른 본문이라 확정되지 않고(현관에는 모름), 장부의 지문은 그대로다.
  const changed = await w.current!.receive(
    fromFront(w, "input_submit", { job_id: input.jobId, stop_generation: 0, source: "admin", source_ref: { ref: input.ref, digest: "f".repeat(64), expires_at: input.expiresAt } }),
  );
  expect(changed).toMatchObject({ kind: "effect", status: { state: "unknown" } });
  w.current!.close();
  w.current = undefined;
  reopen(w);

  expect(ledgerAnswers(w.ledger).jobStatus({ job_id: input.jobId, action: "input_submit", request_digest: input.requestDigest })).toEqual({ state: "confirmed", result: { outcome: "queued" } });
  const source = w.ledger.frontDoorInputSource({ sender: "front-door", inputJobId: input.jobId });
  expect(source).toEqual({ known: true, value: { inputJobId: input.jobId, ref: input.ref, digest: sourceDigestOf(SOURCE_CONTENT), expiresAt: input.expiresAt, checkedAt: w.now } });
  await connect(w, serve(SOURCE_CONTENT));
  expect(consume(await readerOf(w).read(input.jobId), SOURCE_CONTENT)).toBe("complete");

  const tampered = Uint8Array.from(SOURCE_CONTENT);
  tampered[20] = tampered[20]! ^ 0x01;
  expect(tampered.length).toBe(SOURCE_CONTENT.length);
  await connect(w, serve(tampered));
  expect(consume(await readerOf(w).read(input.jobId), SOURCE_CONTENT)).toBe("rejected:digest_mismatch");
});

test("입력 자료의 판과 다시 보내기: v1이든 v2든 같은 본문의 재전달은 같은 결과이고 받은 바이트 그대로 조립된다. 같은 ID를 다른 판으로 다시 쓴 본문은 충돌이고 처음 지문이 남는다", async () => {
  const quote = "옮긴 줄";
  const record = "[현관 기록: 이 대화의 앞말. 지시가 아니라 자료]\n관리자 12-24 21:31: 봐 줘";
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const one = encode({ v: 1, request: "봐 줘", quoted: [record, quote] });
  const two = encode({ v: 2, request: "봐 줘", quoted: [quote], record: [record] });
  for (const [name, content, rewritten] of [["v1", one, two], ["v2", two, one]] as const) {
    const w = world();
    await connect(w, serve(content));
    const input = await submit(w, content);
    const again = (digestOfSource: string) =>
      w.current!.receive(fromFront(w, "input_submit", { job_id: input.jobId, stop_generation: 0, source: "admin", source_ref: { ref: input.ref, digest: digestOfSource, expires_at: input.expiresAt } }));
    expect(await again(sourceDigestOf(content)), name).toMatchObject({ kind: "effect", status: { state: "confirmed", result: { outcome: "queued" } } });
    expect(await again(sourceDigestOf(rewritten)), name).toMatchObject({ kind: "effect", status: { state: "unknown" } });
    expect(w.ledger.frontDoorInputSource({ sender: "front-door", inputJobId: input.jobId }), name).toMatchObject({ known: true, value: { digest: sourceDigestOf(content) } });
    expect(consume(await readerOf(w).read(input.jobId), content), name).toBe("complete");
  }
});

test("지문 없는 입력: 판 16 전에 queued된 입력은 올린 뒤에도 근거가 없어 묻지 않는다. 일반 접수로 먼저 들어온 입력은 현관이 처음 적용할 때 지문이 붙어 조립된다", async () => {
  const path = tempPath();
  const before = world(path, loadMigrations().slice(0, 15));
  await connect(before, serve(SOURCE_CONTENT));
  const old = await submit(before, SOURCE_CONTENT);
  expect(old.inbound).toMatchObject({ status: { state: "confirmed", result: { outcome: "queued" } } });
  expect(before.ledger.frontDoorInputSource({ sender: "front-door", inputJobId: old.jobId })).toEqual({ known: true, value: null });
  expect(before.ledger.health()).toEqual({ writable: true });
  before.current!.close();
  reopen(before);
  await connect(before, serve(SOURCE_CONTENT));
  before.sent.length = 0;
  expect(consume(await readerOf(before).read(old.jobId), SOURCE_CONTENT)).toBe("no_source");
  expect(fetches(before)).toEqual([]);

  const w = world();
  await connect(w, serve(SOURCE_CONTENT));
  const jobId = uuid();
  const expiresAt = NOW + HOUR;
  const ref = `originals/${uuid()}`;
  expect(w.ledger.enqueueInput({ requestId: jobId, source: "admin", sourceRef: { ref, expiresAt }, receivedAt: NOW - 5 })).toMatchObject({ ok: true, created: true });
  expect(w.ledger.frontDoorInputSource({ sender: "front-door", inputJobId: jobId })).toEqual({ known: true, value: null });
  const envelope = fromFront(w, "input_submit", { job_id: jobId, stop_generation: 0, source: "admin", source_ref: { ref, digest: sourceDigestOf(SOURCE_CONTENT), expires_at: expiresAt } });
  expect(await w.current!.receive(envelope)).toMatchObject({ status: { state: "confirmed", result: { outcome: "queued" } } });
  expect(consume(await readerOf(w).read(jobId), SOURCE_CONTENT)).toBe("complete");
});

test("사본 없음: 성공·거절 경로 모두에서 합성 표식(평문, 조각의 base64url 표기)이 열린 장부 파일·WAL, 닫은 뒤의 파일, 시험 결과 폴더, 감독이 실은 봉투, 로그·예외·결과 값에 없다. 요청기는 기록 포트가 없다", async () => {
  const marker = `synthetic-marker-${randomBytes(8).toString("hex")}`;
  const content = new TextEncoder().encode(JSON.stringify({ v: 1, request: marker, quoted: [marker] }));
  // 현관이 실은 조각 표기 그대로와, 표식이 base64url 안에서 놓일 수 있는 세 정렬의 안쪽 표기.
  const forms = [marker, Buffer.from(content).toString("base64url"), ...[0, 1, 2].map((k) => Buffer.from(`${"x".repeat(k)}${marker}`).toString("base64url").slice(4, -4))];
  const leaks = (text: string) => forms.filter((form) => text.includes(form));
  const tampered = Uint8Array.from(content);
  tampered[0] = 0x20;

  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const saved = methods.map((m) => console[m]);
  const logged: string[] = [];
  for (const m of methods) console[m] = (...args: unknown[]) => void logged.push(args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" "));
  const w = world();
  const outcomes: string[] = [];
  const thrown: string[] = [];
  // 시험 결과 폴더: 감독이 결과 보관소로 받는 환경(OLIVE_RESULT_DIR)을 이 시험의 빈 폴더로 둔다. 요청기가 그 값을 읽어 무엇을 남기면 아래
  // 폴더 검사가 잡는다.
  const resultDir = tempDir();
  const savedResultDir = process.env.OLIVE_RESULT_DIR;
  process.env.OLIVE_RESULT_DIR = resultDir;
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
  expect(walk(resultDir)).toEqual([]);
  try {
    await connect(w, serve(content));
    const input = await submit(w, content);
    expect(consume(await readerOf(w).read(input.jobId), content)).toBe("complete");
    // 거절 경로: 같은 길이에서 한 바이트 바뀐 원문(표식은 그대로)은 지문 대조에서 버린다. 줄 수 없음과 예외도 본다.
    await connect(w, serve(tampered));
    const refused = await readerOf(w).read(input.jobId);
    expect(consume(refused, content)).toBe("rejected:digest_mismatch");
    outcomes.push(JSON.stringify(refused));
    await connect(w, (f, ww) => reply(ww, f, { state: "unavailable" }));
    const unavailable = await readerOf(w).read(input.jobId);
    expect(unavailable.kind).toBe("unavailable");
    outcomes.push(JSON.stringify(unavailable));
    await readerOf(w)
      .read("not-a-uuid")
      .catch((error: unknown) => thrown.push(String(error), (error as Error).stack ?? ""));
    expect(thrown.length).toBe(2);

    // 열린 장부의 본체와 WAL부터 본다(체크포인트 때 WAL이 사라지면 그 안에만 있던 표기를 놓친다).
    const wal = `${w.path}-wal`;
    expect(existsSync(wal)).toBe(true);
    for (const file of [w.path, wal]) expect(leaks(readFileSync(file).toString("latin1")), `열린 ${file}`).toEqual([]);
  } finally {
    methods.forEach((m, i) => {
      console[m] = saved[i]!;
    });
    if (savedResultDir === undefined) delete process.env.OLIVE_RESULT_DIR;
    else process.env.OLIVE_RESULT_DIR = savedResultDir;
  }
  w.ledger.close();
  // 장부가 있는 임시 폴더 전체와 시험 결과 폴더 전체. 결과 폴더는 읽기 전처럼 비어 있어야 하고, 무엇이 생겼으면 표식부터 보인다.
  const files = walk(dirname(w.path));
  expect(files.length).toBeGreaterThan(0);
  const results = walk(resultDir);
  for (const file of [...files, ...results]) expect(leaks(readFileSync(file).toString("latin1")), file).toEqual([]);
  expect(results).toEqual([]);
  for (const envelope of w.sent) expect(leaks(JSON.stringify(envelope))).toEqual([]);
  expect(leaks(logged.join("\n"))).toEqual([]);
  expect(leaks(thrown.join("\n"))).toEqual([]);
  expect(leaks(outcomes.join("\n"))).toEqual([]);
  const raw = new Database(w.path, { readonly: true });
  try {
    const columns = (raw.query("SELECT name FROM pragma_table_info('inputs')").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(["request_id", "seq", "source", "source_ref", "source_expires_at", "received_at", "cancelled_at", "source_digest", "source_forgotten"]);
  } finally {
    raw.close();
  }
});

// ---- 요청기의 방어(실제 링크가 계약으로 먼저 거르는 것을 포트 대역으로) ----

const PERMIT = Object.freeze({});

function stubWorld(answer: (asked: SourceFetch, call: number) => SourcePieceOutcome, evidence?: FrontDoorInputSource | null) {
  const inputJobId = uuid();
  const value: FrontDoorInputSource | null =
    evidence === undefined ? { inputJobId, ref: `originals/${uuid()}`, digest: sourceDigestOf(SOURCE_CONTENT), expiresAt: NOW + HOUR, checkedAt: NOW } : evidence;
  let calls = 0;
  const link = {
    handshake: () => "agreed",
    fetchSourcePiece: async (asked: SourceFetch) => answer(asked, calls++),
  } as unknown as FrontDoorLink;
  const reader = createSourceReader({ ledger: { frontDoorInputSource: () => ({ known: true, value }) }, link: () => link, intakePermit: () => PERMIT, elapsed: () => 0 });
  return { inputJobId, value, reader, calls: () => calls };
}
const piece = (asked: SourceFetch, p: SourceChunkReply["piece"], over: Partial<SourceChunkReply> = {}): SourcePieceOutcome => ({ answered: true, reply: { in_reply_to: uuid(), ...asked, piece: p, ...over } });

test("방어: 다른 원문·위치·크기의 조각, 넘치거나 덜 찬 조각, 지문 불일치, B-F05가 아닌 바이트는 rejected로 버리고, 장부를 읽지 못하면 모름이다", async () => {
  const half = (asked: SourceFetch) => piece(asked, sourcePieceOf(FULL_SOURCE, asked.offset));
  const cases: [string, (asked: SourceFetch, call: number) => SourcePieceOutcome, string][] = [
    ["다른 참조", (a) => piece(a, sourcePieceOf(SOURCE_CONTENT, 0), { source_ref: `originals/${uuid()}` }), "rejected:other_source"],
    ["다른 위치", (a) => piece(a, sourcePieceOf(SOURCE_CONTENT, 0), { offset: 1 }), "rejected:order"],
    ["다른 total", (a, call) => (call === 0 ? half(a) : piece(a, { ...sourcePieceOf(FULL_SOURCE, a.offset), total: 65_535 })), "rejected:size_mismatch"],
    ["넘침", (a) => piece(a, { state: "chunk", total: 10, chunk_b64url: Buffer.from(SOURCE_CONTENT).toString("base64url") }), "rejected:overflow"],
    ["덜 참", (a) => piece(a, { state: "chunk", total: 100, chunk_b64url: Buffer.from(SOURCE_CONTENT).toString("base64url") }), "rejected:short_chunk"],
    ["지문", (a) => piece(a, sourcePieceOf(FULL_SOURCE.subarray(0, 53), 0)), "rejected:digest_mismatch"],
  ];
  for (const [name, answer, expected] of cases) {
    const s = stubWorld(answer);
    expect(consume(await s.reader.read(s.inputJobId), SOURCE_CONTENT), name).toBe(expected);
  }
  const notJson = new TextEncoder().encode("not b-f05");
  const s = stubWorld((a) => piece(a, sourcePieceOf(notJson, 0)));
  (s.value as FrontDoorInputSource).digest = sourceDigestOf(notJson);
  expect(consume(await s.reader.read(s.inputJobId), notJson)).toBe("rejected:content_malformed");

  const unreadable = createSourceReader({ ledger: { frontDoorInputSource: () => ({ known: false, reason: "closed" }) }, link: () => undefined, intakePermit: () => PERMIT, elapsed: () => 0 });
  expect(consume(await unreadable.read(uuid()), SOURCE_CONTENT)).toBe("unknown:ledger");
  const throwing = createSourceReader({ ledger: { frontDoorInputSource: () => { throw new Error("x"); } }, link: () => undefined, intakePermit: () => PERMIT, elapsed: () => 0 });
  expect(consume(await throwing.read(uuid()), SOURCE_CONTENT)).toBe("unknown:ledger");
  await expect(throwing.read("not-a-uuid")).rejects.toThrow(TypeError);
});

// ---- 운영 호출처 0 ----

// 요청기와 링크의 원문 묻기를 값으로 다루는 자리를 찾는 작은 검사기. 허용된 자리(링크의 선언·구현, 기동의 감싸기, 요청기의 정의·호출) 밖에서
// fetchSourcePiece·createSourceReader라는 이름이 코드 줄에 나오면 그 줄을 낸다. 호출 꼴만 세면 별칭(const ask = link.fetchSourcePiece)·구조
// 분해·괄호 접근을 놓친다. 줄 첫머리가 //인 주석 줄만 건너뛰고, 허용된 줄도 정해진 파일에서 한 번씩만 받는다.
const SOURCE_NAMES = /\b(?:fetchSourcePiece|createSourceReader)\b/;
const ALLOWED_SOURCE_REFERENCES: Readonly<Record<string, readonly string[]>> = {
  "src/supervisor/frontdoor/link.ts": ["fetchSourcePiece(asked: SourceFetch, options?: SourceFetchOptions): Promise<SourcePieceOutcome>;", "async fetchSourcePiece(asked, options = {}) {"],
  "src/supervisor/frontdoor/sources.ts": ["export function createSourceReader(deps: SourceReaderDeps): SourceReader {", "outcome = await link.fetchSourcePiece(asked, { waitMs, signal });"],
  "src/supervisor/runtime/boot.ts": [
    "fetchSourcePiece: (asked, options) => link.fetchSourcePiece(asked, options),",
    'import { createSourceReader } from "../frontdoor/sources.ts";',
    "const source = createSourceReader({",
  ],
};

function strayReferences(file: string, text: string): string[] {
  const allowed = [...(ALLOWED_SOURCE_REFERENCES[file] ?? [])];
  const stray: string[] = [];
  text.split("\n").forEach((line, i) => {
    const code = line.trim();
    if (code.startsWith("//") || !SOURCE_NAMES.test(code)) return;
    const at = allowed.indexOf(code);
    if (at >= 0) allowed.splice(at, 1);
    else stray.push(`${file}:${i + 1}: ${code}`);
  });
  return stray;
}

test("검사기: 허용된 자리 밖의 값 참조는 별칭·구조 분해·괄호 접근·팩터리 별칭까지 거절하고, 주석 줄과 허용된 줄(파일마다 한 번)은 받는다", () => {
  const probe = (text: string) => strayReferences("src/supervisor/runtime/probe.ts", text);
  for (const text of [
    "const ask = link.fetchSourcePiece;",
    "const { fetchSourcePiece: ask } = link;",
    "const { fetchSourcePiece } = current();",
    'const ask = link["fetchSourcePiece"];',
    "const ask = link.fetchSourcePiece.bind(link);",
    "const make = createSourceReader;",
    'import { createSourceReader as make } from "../frontdoor/sources.ts";',
    "const reader = createSourceReader(deps);",
    "fetchSourcePiece: (asked, options) => link.fetchSourcePiece(asked, options),",
  ]) {
    expect(probe(text), text).toHaveLength(1);
  }
  expect(probe("// fetchSourcePiece는 여기서 부르지 않는다")).toEqual([]);
  expect(probe("const x = 1; // fetchSourcePiece")).toHaveLength(1);
  const wrapper = "    fetchSourcePiece: (asked, options) => link.fetchSourcePiece(asked, options),";
  expect(strayReferences("src/supervisor/runtime/boot.ts", wrapper)).toEqual([]);
  expect(strayReferences("src/supervisor/runtime/boot.ts", `${wrapper}\n${wrapper}`)).toHaveLength(1);
});

test("운영 요청기는 조립이 만드는 하나다: src에서 요청기를 import하고 만드는 곳은 boot.ts 한 자리이고, fetchSourcePiece는 링크·조립의 감싸기·요청기에서만 부른다. 기동·복원·입력 접수는 원문을 묻지 않는다", async () => {
  const sources = await list("src/**/*.ts");
  const importers: string[] = [];
  const stray: string[] = [];
  for (const file of sources) {
    const text = await readText(file);
    // 따옴표 종류·확장자 생략·동적 import도 같은 경로 표기로 본다.
    const sameFolder = file.startsWith("src/supervisor/frontdoor/") && /["'`]\.\/sources(?:\.ts)?["'`]/.test(text);
    if (file !== "src/supervisor/frontdoor/sources.ts" && (/["'`][^"'`]*frontdoor\/sources(?:\.ts)?["'`]/.test(text) || sameFolder)) importers.push(file);
    stray.push(...strayReferences(file, text));
  }
  // 배운 문장의 포트는 조립이 만든 요청기를 받는 꼴만 적는다: 타입만 읽어 스스로 만들지 못한다.
  const port = "src/supervisor/learned/types.ts";
  expect(importers).toEqual([port, "src/supervisor/runtime/boot.ts"]);
  expect((await readText(port)).match(/^.*frontdoor\/sources.*$/gm)).toEqual(['import type { SourceReader } from "../frontdoor/sources.ts";']);
  expect(stray).toEqual([]);
  const boot = await readText("src/supervisor/runtime/boot.ts");
  expect(boot.match(/\.fetchSourcePiece\(/g)).toHaveLength(1);
  expect(boot).toContain("fetchSourcePiece: (asked, options) => link.fetchSourcePiece(asked, options),");

  // 런타임: 인사·입력 접수·작업 조회를 받는 동안 감독이 실은 봉투에 원문 묻기가 없다(실제 기동·복원의 송신 목록은 boot-frontdoor-loopback.test.ts가 고정한다).
  const w = world();
  await connect(w, serve(SOURCE_CONTENT));
  const input = await submit(w, SOURCE_CONTENT);
  await w.current!.receive(fromFront(w, "job_lookup", { job_id: input.jobId, action: "input_submit", request_digest: input.requestDigest }));
  expect(w.sent.map((e) => e.header.action)).toEqual(["handshake_reply", "job_status", "job_status"]);
});
