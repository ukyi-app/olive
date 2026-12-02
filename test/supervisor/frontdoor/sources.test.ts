// 감독의 입력 원문 요청기(src/supervisor/frontdoor/sources.ts, D-232)의 인수 시험. 실제 장부(같은 SQLite 닫고 다시 열기 포함)와 실제
// 현관 링크 위에서, 시험이 현관 노릇을 하며 조각을 답한다. 시험 소비자는 합성 원문 한 건을 기대 바이트와 대조한 뒤 지운다(원문을 두지 않는다).
// 운영 호출처가 없다는 것(기동·복원·입력 접수에서 부르지 않음)도 여기서 고정한다.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
import { digest, NOW, open, ready, tempPath } from "../../ledger/helpers.ts";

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
  elapsed: number;
  current: FrontDoorLink | undefined;
  // 감독이 실은 봉투 전부(연결마다 따로 세지 않는다).
  sent: Envelope[];
}

function world(path = tempPath(), migrations?: ReturnType<typeof loadMigrations>): World {
  const w = { path, now: NOW, intakeOpen: true, elapsed: 0, current: undefined, sent: [] } as unknown as World;
  w.ledger = ready(open(path, { clock: () => w.now, ...(migrations ? { migrations } : {}) }));
  return w;
}

function reopen(w: World): void {
  w.ledger.close();
  w.ledger = ready(open(w.path, { clock: () => w.now }));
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

// 새 현관 연결 하나를 맺어 지금 연결로 둔다. 감독이 원문을 물으면 responder의 답을 같은 연결로 돌려준다. 기다림은 40ms로 줄인다.
async function connect(w: World, responder: Responder = () => undefined): Promise<FrontDoorLink> {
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
    setTimer: (_ms, fire) => {
      const timer = setTimeout(fire, 40);
      return () => clearTimeout(timer);
    },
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

const readerOf = (w: World) => createSourceReader({ ledger: w.ledger, link: () => w.current, intakeOpen: () => w.intakeOpen, elapsed: () => w.elapsed });
const fetches = (w: World) => w.sent.filter((e) => e.header.action === "source_fetch").map((e) => askedOf(e).offset);

// 시험 소비자: 합성 한 건을 기대 바이트와 대조하고 지운다. 결과의 종류만 돌려준다.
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

test("만료: 원문 만료 1ms 전에는 조립하고, 정각에는 묻지 않는다. 조립 도중 만료 정각이 되면 다 모은 바이트를 버린다", async () => {
  const w = world();
  await connect(w, serve(FULL_SOURCE));
  const input = await submit(w, FULL_SOURCE, { expiresAt: NOW + HOUR });
  w.now = input.expiresAt - 1;
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("complete");
  w.sent.length = 0;
  w.now = input.expiresAt;
  expect(consume(await readerOf(w).read(input.jobId), FULL_SOURCE)).toBe("no_source");
  expect(fetches(w)).toEqual([]);

  const late = world();
  await connect(late, (f, ww) => {
    if (askedOf(f).offset === CHUNK) ww.now = lateInput.expiresAt;
    return reply(ww, f, sourcePieceOf(FULL_SOURCE, askedOf(f).offset));
  });
  const lateInput = await submit(late, FULL_SOURCE, { expiresAt: NOW + HOUR });
  late.now = lateInput.expiresAt - 1;
  expect(consume(await readerOf(late).read(lateInput.jobId), FULL_SOURCE)).toBe("no_source");
  expect(fetches(late)).toEqual([0, CHUNK]);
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
  expect(source).toEqual({ known: true, value: { inputJobId: input.jobId, ref: input.ref, digest: sourceDigestOf(SOURCE_CONTENT), expiresAt: input.expiresAt } });
  await connect(w, serve(SOURCE_CONTENT));
  expect(consume(await readerOf(w).read(input.jobId), SOURCE_CONTENT)).toBe("complete");

  const tampered = Uint8Array.from(SOURCE_CONTENT);
  tampered[20] = tampered[20]! ^ 0x01;
  expect(tampered.length).toBe(SOURCE_CONTENT.length);
  await connect(w, serve(tampered));
  expect(consume(await readerOf(w).read(input.jobId), SOURCE_CONTENT)).toBe("rejected:digest_mismatch");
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

test("사본 없음: 다 모은 원문의 표식이 장부 파일·WAL·감독이 실은 봉투에 없다. 요청기는 기록 포트가 없다", async () => {
  const marker = `synthetic-marker-${randomBytes(8).toString("hex")}`;
  const content = new TextEncoder().encode(JSON.stringify({ v: 1, request: marker, quoted: [marker] }));
  const w = world();
  await connect(w, serve(content));
  const input = await submit(w, content);
  expect(consume(await readerOf(w).read(input.jobId), content)).toBe("complete");
  const b64 = Buffer.from(content).toString("base64url").slice(0, 24);
  // 열린 장부의 WAL을 먼저 보고, 닫아 체크포인트한 뒤 본체를 다시 본다.
  const wal = `${w.path}-wal`;
  if (existsSync(wal)) expect(readFileSync(wal).toString("latin1").includes(marker)).toBe(false);
  w.ledger.close();
  for (const file of [w.path, wal, `${w.path}-journal`]) {
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file).toString("latin1");
    expect(bytes.includes(marker), file).toBe(false);
    expect(bytes.includes(b64), file).toBe(false);
  }
  for (const envelope of w.sent) expect(JSON.stringify(envelope).includes(marker)).toBe(false);
  const raw = new Database(w.path, { readonly: true });
  try {
    const columns = (raw.query("SELECT name FROM pragma_table_info('inputs')").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(["request_id", "seq", "source", "source_ref", "source_expires_at", "received_at", "cancelled_at", "source_digest"]);
  } finally {
    raw.close();
  }
});

// ---- 요청기의 방어(실제 링크가 계약으로 먼저 거르는 것을 포트 대역으로) ----

function stubWorld(answer: (asked: SourceFetch, call: number) => SourcePieceOutcome, evidence?: FrontDoorInputSource | null) {
  const inputJobId = uuid();
  const value = evidence === undefined ? { inputJobId, ref: `originals/${uuid()}`, digest: sourceDigestOf(SOURCE_CONTENT), expiresAt: NOW + HOUR } : evidence;
  let calls = 0;
  const link = {
    handshake: () => "agreed",
    fetchSourcePiece: async (asked: SourceFetch) => answer(asked, calls++),
  } as unknown as FrontDoorLink;
  const reader = createSourceReader({ ledger: { frontDoorInputSource: () => ({ known: true, value }) }, link: () => link, intakeOpen: () => true, elapsed: () => 0 });
  return { inputJobId, value, reader };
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

  const unreadable = createSourceReader({ ledger: { frontDoorInputSource: () => ({ known: false, reason: "closed" }) }, link: () => undefined, intakeOpen: () => true, elapsed: () => 0 });
  expect(consume(await unreadable.read(uuid()), SOURCE_CONTENT)).toBe("unknown:ledger");
  const throwing = createSourceReader({ ledger: { frontDoorInputSource: () => { throw new Error("x"); } }, link: () => undefined, intakeOpen: () => true, elapsed: () => 0 });
  expect(consume(await throwing.read(uuid()), SOURCE_CONTENT)).toBe("unknown:ledger");
  await expect(throwing.read("not-a-uuid")).rejects.toThrow(TypeError);
});

// ---- 운영 호출처 0 ----

test("운영 호출처가 없다: src에서 요청기를 import하거나 만드는 곳이 없고, fetchSourcePiece는 링크·조립의 감싸기·요청기에서만 부른다. 기동·복원·입력 접수는 원문을 묻지 않는다", async () => {
  const sources = await list("src/**/*.ts");
  const importers: string[] = [];
  const callers: string[] = [];
  for (const file of sources) {
    const text = await readText(file);
    const sameFolder = file.startsWith("src/supervisor/frontdoor/") && /from\s+"\.\/sources\.ts"/.test(text);
    if (file !== "src/supervisor/frontdoor/sources.ts" && (/from\s+"[^"]*frontdoor\/sources\.ts"/.test(text) || sameFolder || text.includes("createSourceReader("))) importers.push(file);
    if (/\.fetchSourcePiece\(/.test(text)) callers.push(file);
  }
  expect(importers).toEqual([]);
  expect(callers.sort()).toEqual(["src/supervisor/frontdoor/sources.ts", "src/supervisor/runtime/boot.ts"]);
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
