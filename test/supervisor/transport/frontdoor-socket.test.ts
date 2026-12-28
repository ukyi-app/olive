// 현관 소켓 어댑터(frontdoor-socket.ts)와 연결 서버의 현관 잇기. 루프백(127.0.0.1)의 빈 포트에서 실제 상호 TLS로 연다.
// 링크는 대부분 시험이 받는 값을 적는 가짜이고, 인사 한 바퀴는 실제 링크(createFrontDoorLink)와 v2 서명으로 돈다.
import { afterEach, describe, expect, test } from "bun:test";
import { X509Certificate, generateKeyPairSync, randomBytes } from "node:crypto";
import * as tls from "node:tls";
import { CONTRACT as CONTRACT_V2, type Envelope, FRONTDOOR_CONTRACT, limits as limitsV2 } from "../../../src/contract/v2/index.ts";
import { createFrontDoorLink, createNonceBook, type FrontDoorLink, type Inbound } from "../../../src/supervisor/frontdoor/link.ts";
import { createFrontDoorReceiver, type FrontDoorNote, type FrontDoorReceiver, type FrontDoorSend } from "../../../src/supervisor/transport/frontdoor-socket.ts";
import { RegistryState } from "../../../src/supervisor/transport/registry.ts";
import { type ServerNote, startConnectionServer } from "../../../src/supervisor/transport/server.ts";
import { startTlsServer } from "../../../src/supervisor/transport/tls-server.ts";
import { createFrameDecoder, FRAME_MAX_BODY_BYTES, encodeFrame } from "../../../src/transport/framing.ts";
import { type RawTlsMaterial, readCertificateFacts } from "../../../src/transport/tls-policy.ts";
import { type Issued, SUPERVISOR_DNS, makePki } from "../../transport/certs.ts";

const HOST = "127.0.0.1";
const FRONT_DOOR_URI = "spiffe://olive.internal/ns/olive-frontdoor/front-door";
const pki = makePki();
const otherPki = makePki("olive-internal-ca-g2");
const frontLeaf = () => pki.executor({ subject: "front-door", uris: [FRONT_DOOR_URI] });
const material = (leaf: Issued, trust: string = pki.ca.pem): RawTlsMaterial => ({ certificatePem: leaf.pem, privateKeyPem: leaf.keyPem, trustBundlePem: trust });

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("기다리던 상태가 오지 않았다");
    await Bun.sleep(5);
  }
}

function frame(value: unknown): Uint8Array {
  const encoded = encodeFrame(new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)));
  if (!encoded.ok) throw new Error(encoded.reason);
  return encoded.frame;
}

// ---- 가짜 링크: 받은 값을 적고, 답은 시험이 정한다 ----

interface Fake {
  readonly id: number;
  readonly received: unknown[];
  readonly send: FrontDoorSend;
  closed: boolean;
  readonly link: FrontDoorLink;
}
type Respond = (raw: unknown, fake: Fake) => Inbound | Promise<Inbound>;
const REJECTED: Inbound = { kind: "rejected", reason: "bad_signature" };
const isHandshake = (raw: unknown) => (raw as { header?: { action?: unknown } } | null)?.header?.action === "handshake";
// 인사 봉투면 답을 싣고 agreed, 아니면 거절. 답 봉투의 꼴은 이 어댑터가 보지 않는다.
const greetBack: Respond = async (raw, fake) => {
  if (!isHandshake(raw)) return REJECTED;
  try {
    await fake.send({ header: { action: "handshake_reply" }, body: { n: fake.id } } as unknown as Envelope);
    return { kind: "handshake", state: "agreed", replied: true };
  } catch {
    return { kind: "handshake", state: "agreed", replied: false };
  }
};

function fakes(respond: { fn: Respond }) {
  const made: Fake[] = [];
  const createLink = (send: FrontDoorSend): FrontDoorLink => {
    const fake = { id: made.length + 1, received: [] as unknown[], send, closed: false } as Fake;
    (fake as { link: FrontDoorLink }).link = {
      receive: (raw) => {
        fake.received.push(raw);
        return Promise.resolve(respond.fn(raw, fake));
      },
      handshake: () => "none",
      readStopRecord: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      lookupJob: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      sendOutput: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      fetchSourcePiece: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      lookupRepositoryBase: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      lookupPullRequest: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      fetchKnowledgePiece: () => Promise.resolve({ answered: false, cause: "disconnected" }),
      peerRow: () => undefined,
      close: () => {
        fake.closed = true;
      },
    };
    made.push(fake);
    return fake.link;
  };
  return { made, createLink };
}

// ---- 수신기와 TLS 서버 ----

interface Rig {
  readonly port: number;
  readonly receiver: FrontDoorReceiver;
  readonly notes: FrontDoorNote[];
  readonly made: Fake[];
  readonly clock: { t: number };
  readonly respond: { fn: Respond };
  closedOf(connection: number): FrontDoorNote[];
}

async function rig(over: { maxPendingWriteBytes?: number; createLink?: (send: FrontDoorSend) => FrontDoorLink } = {}): Promise<Rig> {
  const notes: FrontDoorNote[] = [];
  const clock = { t: Date.now() };
  const respond = { fn: greetBack };
  const { made, createLink } = fakes(respond);
  const receiver = createFrontDoorReceiver({
    createLink: over.createLink ?? createLink,
    clock: () => clock.t,
    maxPendingWriteBytes: over.maxPendingWriteBytes ?? limitsV2.MAX_MESSAGE_BYTES,
    observe: (note) => notes.push(note),
  });
  const server = await startTlsServer({
    host: HOST,
    port: 0,
    material: material(pki.supervisor()),
    now: Date.now,
    onConnection: (c) => c.socket.destroy(),
    onFrontDoor: (c) => receiver.admit(c),
    frontDoorNamespace: "olive-frontdoor",
  });
  cleanup.push(() => server.close());
  cleanup.push(() => receiver.close());
  return { port: server.port, receiver, notes, made, clock, respond, closedOf: (id) => notes.filter((n) => n.kind === "closed" && n.connection === id) };
}

interface Door {
  readonly socket: tls.TLSSocket;
  readonly frames: unknown[];
  closed(): boolean;
  write(bytes: Uint8Array): void;
}

// 현관 하나가 붙는다. 수신기가 그 연결을 연 뒤(opened) 돌려준다.
async function door(port: number, notes: FrontDoorNote[], leaf: Issued = frontLeaf(), awaitOpened = true, trust: string = pki.ca.pem): Promise<Door> {
  const before = notes.filter((n) => n.kind === "opened" || n.kind === "refused").length;
  const socket = tls.connect({ host: HOST, port, servername: SUPERVISOR_DNS, ca: trust, key: leaf.keyPem, cert: leaf.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanup.push(() => socket.destroy());
  const frames: unknown[] = [];
  const decoder = createFrameDecoder();
  socket.on("data", (chunk: Buffer) => {
    for (const envelope of decoder.push(new Uint8Array(chunk)).envelopes) frames.push(envelope.value);
  });
  let closed = false;
  socket.once("close", () => (closed = true));
  if (awaitOpened) await until(() => notes.filter((n) => n.kind === "opened" || n.kind === "refused").length > before);
  return { socket, frames, closed: () => closed, write: (bytes) => socket.write(bytes) };
}

const HANDSHAKE = { header: { action: "handshake" }, body: {} };

describe("틀과 차례", () => {
  test("v2 봉투 상한은 바이트 틀의 상한과 같다(같은 디코더를 쓰는 근거)", () => {
    expect(limitsV2.MAX_MESSAGE_BYTES).toBe(FRAME_MAX_BODY_BYTES);
    expect(FRAME_MAX_BODY_BYTES).toBe(65_536);
  });

  test("한 조각의 봉투 둘은 들어온 차례대로, 앞 receive가 끝난 뒤에 다음을 넘긴다", async () => {
    const r = await rig();
    const gates: (() => void)[] = [];
    r.respond.fn = () => new Promise<Inbound>((resolve) => gates.push(() => resolve(REJECTED)));
    const d = await door(r.port, r.notes);
    d.write(Buffer.concat([frame({ n: 1 }), frame({ n: 2 })]));
    await until(() => r.made[0]!.received.length === 1);
    await Bun.sleep(30);
    expect(r.made[0]!.received).toEqual([{ n: 1 }]);
    gates.shift()!();
    await until(() => r.made[0]!.received.length === 2);
    expect(r.made[0]!.received).toEqual([{ n: 1 }, { n: 2 }]);
    gates.shift()!();
  });

  test("본문 65,536바이트는 받고, 65,537바이트를 말하는 접두는 버퍼를 잡기 전에 닫는다(링크에 닿지 않음)", async () => {
    const r = await rig();
    r.respond.fn = () => REJECTED;
    const body = `{"p":"${"a".repeat(65_536 - 8)}"}`;
    expect(new TextEncoder().encode(body).length).toBe(65_536);
    const ok = await door(r.port, r.notes);
    ok.write(frame(body));
    await until(() => r.made[0]!.received.length === 1);
    expect((r.made[0]!.received[0] as { p: string }).p.length).toBe(65_528);

    const big = await door(r.port, r.notes);
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, 65_537, false);
    big.write(prefix);
    await until(() => big.closed());
    expect(r.closedOf(2)).toEqual([{ kind: "closed", connection: 2, cause: "frame", frame: "frame_too_large" }]);
    expect(r.made[1]!.received).toEqual([]);
    expect(r.made[1]!.closed).toBe(true);
  });

  test("중복 키는 해석 전에 닫고, 같은 조각에서 앞서 자른 봉투도 넘기지 않는다", async () => {
    const r = await rig();
    r.respond.fn = () => REJECTED;
    const d = await door(r.port, r.notes);
    d.write(Buffer.concat([frame({ n: 1 }), frame('{"a":1,"a":2}')]));
    await until(() => d.closed());
    expect(r.closedOf(1)).toEqual([{ kind: "closed", connection: 1, cause: "frame", frame: "frame_duplicate_key" }]);
    expect(r.made[0]!.received).toEqual([]);
  });
});

describe("연결 하나", () => {
  test("인사의 답을 싣지 못하면(replied: false) 그 소켓을 닫는다", async () => {
    const r = await rig();
    r.respond.fn = () => ({ kind: "handshake", state: "agreed", replied: false });
    const d = await door(r.port, r.notes);
    d.write(frame(HANDSHAKE));
    await until(() => d.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["handshake_unreplied"]);
    expect(r.receiver.current()).toBeUndefined();
  });

  test("새 연결이 인사에 답받으면 지금 연결이 되고 옛 지금 연결을 닫는다. 그 전까지 옛 연결이 지금 연결이다", async () => {
    const r = await rig();
    const first = await door(r.port, r.notes);
    first.write(frame(HANDSHAKE));
    // 서버가 답을 실은 때와 이쪽 소켓이 그 틀을 읽은 때는 다르다.
    await until(() => r.receiver.current() === r.made[0]!.link && first.frames.length > 0);
    expect(first.frames).toEqual([{ header: { action: "handshake_reply" }, body: { n: 1 } }]);

    const second = await door(r.port, r.notes);
    expect(r.receiver.current()).toBe(r.made[0]!.link);
    expect(first.closed()).toBe(false);
    second.write(frame(HANDSHAKE));
    await until(() => first.closed());
    expect(r.receiver.current()).toBe(r.made[1]!.link);
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["superseded"]);
    expect([r.made[0]!.closed, r.made[1]!.closed]).toEqual([true, false]);
    expect(second.closed()).toBe(false);
  });

  test("인사 전 연결은 하나만 둔다: 새 연결이 오면 인사 전인 옛 연결을 닫는다", async () => {
    const r = await rig();
    const first = await door(r.port, r.notes);
    await door(r.port, r.notes);
    await until(() => first.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["superseded"]);
  });

  test("다른 네임스페이스의 현관 인증서는 수신에 오지 않아 인사 전 연결을 밀어내지 못한다. 같은 네임스페이스는 지금처럼 밀어낸다", async () => {
    const r = await rig();
    const first = await door(r.port, r.notes);
    const foreign = await door(r.port, r.notes, pki.executor({ subject: "front-door", uris: ["spiffe://olive.internal/ns/olive-other/front-door"] }), false);
    await until(() => foreign.closed());
    expect(first.closed()).toBe(false);
    expect(r.closedOf(1)).toEqual([]);
    expect(r.made).toHaveLength(1);
    await door(r.port, r.notes);
    await until(() => first.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["superseded"]);
  });

  test("상대가 끊으면 링크를 닫고 지금 연결이 빈다", async () => {
    const r = await rig();
    const d = await door(r.port, r.notes);
    d.write(frame(HANDSHAKE));
    await until(() => r.receiver.current() !== undefined);
    d.socket.end();
    await until(() => r.made[0]!.closed);
    expect(r.receiver.current()).toBeUndefined();
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["peer"]);
  });

  test("링크를 만들지 못하면 열지 않고 닫는다", async () => {
    const r = await rig({
      createLink: () => {
        throw new Error("시험");
      },
    });
    const d = await door(r.port, r.notes);
    await until(() => d.closed());
    expect(r.notes).toEqual([{ kind: "refused", reason: "link_failed" }]);
  });

  test("보내기: 틀 하나로 싣고 로컬 쓰기가 끝나면 풀린다. 대기량 상한을 넘으면 싣지 않고 연결을 닫는다", async () => {
    const r = await rig({ maxPendingWriteBytes: 40 });
    r.respond.fn = () => REJECTED;
    const d = await door(r.port, r.notes);
    const send = r.made[0]!.send;
    await send({ a: 1 } as unknown as Envelope);
    await until(() => d.frames.length === 1);
    expect(d.frames).toEqual([{ a: 1 }]);
    let refused: unknown = null;
    await send({ a: "x".repeat(64) } as unknown as Envelope).catch((error: Error) => (refused = error.message));
    expect(refused).toBe("send_backlog");
    await until(() => d.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["send_backlog"]);
    let after: unknown = null;
    await send({ a: 2 } as unknown as Envelope).catch((error: Error) => (after = error.message));
    expect(after).toBe("closed");
  });

  test("maxPendingWriteBytes가 양의 정수가 아니면 만들지 않는다", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => createFrontDoorReceiver({ createLink: fakes({ fn: greetBack }).createLink, clock: Date.now, maxPendingWriteBytes: bad })).toThrow(TypeError);
    }
  });
});

describe("닫기 규칙(실행기 연결과 같음)", () => {
  test("상대 인증서의 만료 정각: 박자 시각이 정각 전이면 두고, 정각이면 peer_expired로 닫는다", async () => {
    const r = await rig();
    const leaf = frontLeaf();
    const notAfter = readCertificateFacts(leaf.der)!.notAfter;
    const d = await door(r.port, r.notes, leaf);
    r.receiver.tick(notAfter - 1);
    await Bun.sleep(20);
    expect(d.closed()).toBe(false);
    r.receiver.tick(notAfter);
    await until(() => d.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["peer_expired"]);
  });

  test("만료 정각 이후에 온 바이트는 틀로 자르지 않고 닫는다", async () => {
    const r = await rig();
    const leaf = frontLeaf();
    const d = await door(r.port, r.notes, leaf);
    r.clock.t = readCertificateFacts(leaf.der)!.notAfter;
    d.write(frame(HANDSHAKE));
    await until(() => d.closed());
    expect(r.made[0]!.received).toEqual([]);
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["peer_expired"]);
  });

  test("박자 시각을 읽지 못하면(null, NaN) 모든 연결을 clock_failed로 닫는다", async () => {
    for (const at of [null, Number.NaN]) {
      const r = await rig();
      const d = await door(r.port, r.notes);
      r.receiver.tick(at);
      await until(() => d.closed());
      expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["clock_failed"]);
    }
  });

  test("새 신뢰 묶음에 상대 leaf의 발급 기관이 없으면 trust_changed로 닫고, 있으면 둔다", async () => {
    const r = await rig();
    const d = await door(r.port, r.notes);
    expect(r.receiver.retrust({ certificates: [new X509Certificate(pki.ca.pem)] })).toBe(0);
    expect(d.closed()).toBe(false);
    expect(r.receiver.retrust({ certificates: [new X509Certificate(otherPki.ca.pem)] })).toBe(1);
    await until(() => d.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["trust_changed"]);
  });

  test("close()는 모든 연결을 shutdown으로 닫고, 뒤에 오는 연결은 열지 않는다", async () => {
    const r = await rig();
    const d = await door(r.port, r.notes);
    r.receiver.close();
    await until(() => d.closed());
    expect(r.closedOf(1).map((n) => (n as { cause: string }).cause)).toEqual(["shutdown"]);
    const late = await door(r.port, r.notes);
    await until(() => late.closed());
    expect(r.notes.at(-1)).toEqual({ kind: "refused", reason: "stopping" });
  });
});

test("실제 링크: 현관의 서명된 인사에 감독이 같은 연결로 답하고, 그 연결이 지금 연결(이웃 행 match)이 된다", async () => {
  const front = generateKeyPairSync("ed25519");
  const supervisor = generateKeyPairSync("ed25519");
  const notes: FrontDoorNote[] = [];
  const nonces = createNonceBook(Date.now);
  const receiver = createFrontDoorReceiver({
    createLink: (send) =>
      createFrontDoorLink({
        now: Date.now,
        frontDoorKey: () => front.publicKey,
        seal: (input) => FRONTDOOR_CONTRACT.seal(input, supervisor.privateKey),
        random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
        policyRevision: "policy-7",
        authority: () => ({ intakeOpen: false, generations: { stop: { known: false }, execution: { known: false } } }),
        nonces,
        send,
        answers: { jobStatus: () => ({ state: "unknown" }), executionGeneration: () => undefined },
        effects: {
          apply: () => {
            throw new Error("no_effects");
          },
        },
        setTimer: (ms, fire) => {
          const t = setTimeout(fire, ms);
          return () => clearTimeout(t);
        },
        replyWaitMs: 5_000,
      }),
    clock: Date.now,
    maxPendingWriteBytes: limitsV2.MAX_MESSAGE_BYTES,
    observe: (note) => notes.push(note),
  });
  cleanup.push(() => receiver.close());
  const server = await startTlsServer({ host: HOST, port: 0, material: material(pki.supervisor()), now: Date.now, onConnection: (c) => c.socket.destroy(), onFrontDoor: (c) => receiver.admit(c), frontDoorNamespace: "olive-frontdoor" });
  cleanup.push(() => server.close());
  const d = await door(server.port, notes);
  const requestId = crypto.randomUUID();
  const hello = FRONTDOOR_CONTRACT.seal(
    { sender: "front-door", recipient: "supervisor", action: "handshake", request_id: requestId, issued_at: Date.now(), nonce: randomBytes(16).toString("hex"), body: { policy_revision: "policy-7" } },
    front.privateKey,
  );
  d.write(frame(hello));
  await until(() => d.frames.length === 1);
  const reply = d.frames[0] as Envelope;
  expect([reply.header.action, reply.header.sender, reply.header.recipient, reply.body]).toEqual(["handshake_reply", "supervisor", "front-door", { in_reply_to: requestId, policy_revision: "policy-7" }]);
  await until(() => receiver.current() !== undefined);
  expect(receiver.current()!.peerRow()).toEqual({ peer: "front-door", contract: CONTRACT_V2, policy: "match" });
});

describe("연결 서버의 현관 잇기(server.ts)", () => {
  // namespace가 null이면 frontDoorNamespace를 넘기지 않는다.
  async function connectionServer(withFrontDoor: boolean, namespace: string | null = withFrontDoor ? "olive-frontdoor" : null) {
    const notes: ServerNote[] = [];
    const doorNotes: FrontDoorNote[] = [];
    const clock = { t: Date.now() };
    const { made, createLink } = fakes({ fn: greetBack });
    const receiver = createFrontDoorReceiver({ createLink, clock: () => clock.t, maxPendingWriteBytes: limitsV2.MAX_MESSAGE_BYTES, observe: (n) => doorNotes.push(n) });
    const started = await startConnectionServer({
      host: HOST,
      port: 0,
      material: material(pki.supervisor()),
      clock: () => clock.t,
      registry: RegistryState.start({ environment: "home", targets: [{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }] }),
      restorer: () => ({ stopGeneration: () => 1 }),
      runGeneration: () => undefined,
      nonces: { consume: () => true },
      reply: {
        seal: () => {
          throw new Error("시험은 답하지 않는다");
        },
        requestId: () => crypto.randomUUID(),
        nonce: () => randomBytes(16).toString("hex"),
      },
      deliver: () => {},
      observe: (n) => notes.push(n),
      maxPendingWriteBytes: limitsV2.MAX_MESSAGE_BYTES,
      ...(withFrontDoor ? { frontDoor: receiver } : {}),
      ...(namespace !== null ? { frontDoorNamespace: namespace } : {}),
    });
    if (!started.ok) {
      receiver.close();
      throw new Error(started.failure.kind);
    }
    cleanup.push(() => started.server.close());
    return { server: started.server, notes, doorNotes, made, clock, receiver };
  }

  test("현관 수신이 없으면 현관 인증서는 rejected_tls(identity_mismatch)이고 판단에 열리지 않는다", async () => {
    const c = await connectionServer(false);
    const d = await door(c.server.port, [], frontLeaf(), false);
    await until(() => d.closed());
    expect(c.notes).toEqual([{ kind: "rejected_tls", reason: "identity_mismatch" }]);
  });

  test("현관 수신과 frontDoorNamespace는 짝이다: 하나만 있거나 꼴이 틀리면 bad_settings로 시작하지 않는다", async () => {
    await expect(connectionServer(true, null)).rejects.toThrow("bad_settings");
    await expect(connectionServer(false, "olive-frontdoor")).rejects.toThrow("bad_settings");
    await expect(connectionServer(true, "")).rejects.toThrow("bad_settings");
  });

  test("현관 인증서는 현관 수신으로 가고 연결 표에는 열리지 않는다. 박자·재료 교체·종료가 현관 연결에도 닿는다", async () => {
    const c = await connectionServer(true);
    const leaf = frontLeaf();
    const first = await door(c.server.port, c.doorNotes, leaf);
    expect(c.notes).toEqual([]);
    expect(c.made).toHaveLength(1);

    c.clock.t = readCertificateFacts(leaf.der)!.notAfter;
    c.server.tick();
    await until(() => first.closed());
    expect(c.doorNotes.filter((n) => n.kind === "closed").map((n) => (n as { cause: string }).cause)).toEqual(["peer_expired"]);

    c.clock.t = Date.now();
    const second = await door(c.server.port, c.doorNotes);
    const reload = c.server.reloadMaterial(material(otherPki.supervisor(), otherPki.ca.pem));
    expect(reload).toEqual({ kind: "replaced", notAfter: readCertificateFacts(otherPki.supervisor().der)!.notAfter, closed: 1 });
    await until(() => second.closed());

    const third = await door(c.server.port, c.doorNotes, otherPki.executor({ uris: [FRONT_DOOR_URI] }), true, otherPki.ca.pem);
    await c.server.close();
    await until(() => third.closed());
    expect(c.doorNotes.filter((n) => n.kind === "closed").map((n) => (n as { cause: string }).cause)).toEqual(["peer_expired", "trust_changed", "shutdown"]);
  });
});
