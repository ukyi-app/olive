// 현관 신원(D-68)의 판정과 같은 포트의 수신 가르기(D-66). 현관 인증서로 실행기나 감독 행세를 할 수 없음을 보인다.
// 실행기 쪽 판정과 감독 수신의 실행기 판정은 test/transport/tls.test.ts가 그대로 지킨다. 여기는 현관이 더해진 경계만 본다.
// 루프백(127.0.0.1)의 빈 포트에서만 연다. 인증서는 시험 안에서 만든다(certs.ts).
import { afterEach, describe, expect, test } from "bun:test";
import * as tls from "node:tls";
import { type CertifiedExecutorConnection, type CertifiedFrontDoorConnection, startTlsServer } from "../../src/supervisor/transport/tls-server.ts";
import { TlsConnectError, createTlsClient } from "../../src/transport/tls-client.ts";
import { type PeerCertificate, type PeerRejectReason, type RawTlsMaterial, checkPeer, parseIdentityUri, readCertificateFacts } from "../../src/transport/tls-policy.ts";
import { EKU_CLIENT, EKU_SERVER, type Issued, READER_URI, SUPERVISOR_DNS, SUPERVISOR_URI, makePki } from "./certs.ts";

const HOST = "127.0.0.1";
const FRONT_DOOR_URI = "spiffe://olive.internal/ns/olive-frontdoor/front-door";
const pki = makePki();
const otherCa = makePki("other-ca");
const frontDoor = (over: Parameters<typeof pki.executor>[0] = {}) => pki.executor({ subject: "front-door", uris: [FRONT_DOOR_URI], ...over });

const material = (leaf: Issued, trust: string = pki.ca.pem): RawTlsMaterial => ({ certificatePem: leaf.pem, privateKeyPem: leaf.keyPem, trustBundlePem: trust });
const peerOf = (leaf: Issued): PeerCertificate => ({ chainVerified: true, facts: readCertificateFacts(leaf.der) });
const NOW = Date.now();

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("기다리던 상태가 오지 않았다");
    await Bun.sleep(10);
  }
}

describe("신원 꼴", () => {
  test("front-door는 네임스페이스 바로 아래의 한 이름이고, executor/front-door는 실행기 신원 그대로다", () => {
    expect(parseIdentityUri(FRONT_DOOR_URI)).toEqual({ kind: "front_door", namespace: "olive-frontdoor", uri: FRONT_DOOR_URI });
    const asTarget = "spiffe://olive.internal/ns/olive-reader/executor/front-door";
    expect(parseIdentityUri(asTarget)).toEqual({ kind: "executor", namespace: "olive-reader", target: "front-door", uri: asTarget });
    expect(parseIdentityUri(SUPERVISOR_URI)?.kind).toBe("supervisor");
    expect(parseIdentityUri(READER_URI)?.kind).toBe("executor");
    for (const bad of [
      "spiffe://olive.internal/ns/olive-frontdoor/front-door/x",
      "spiffe://olive.internal/ns/olive-frontdoor/front-door/",
      "spiffe://olive.internal/ns/olive-frontdoor/frontdoor",
      "spiffe://olive.internal/ns/olive-frontdoor/front_door",
      "spiffe://olive.internal/ns/olive-frontdoor/Front-door",
      "spiffe://olive.internal/ns/Olive-frontdoor/front-door",
      "spiffe://olive.internal/ns/-olive/front-door",
      "spiffe://olive.internal/ns//front-door",
      "spiffe://olive.internal/front-door",
      "spiffe://olive.internal/ns/olive-frontdoor/executor/front-door/x",
      "spiffe://olive.example/ns/olive-frontdoor/front-door",
    ]) {
      expect([bad, parseIdentityUri(bad)]).toEqual([bad, undefined]);
    }
  });
});

describe("판정: 현관 기대", () => {
  test("현관 꼴 URI 하나, 클라이언트 용도, DNS 없음만 받는다", () => {
    const ok = checkPeer(peerOf(frontDoor()), { role: "front_door" }, NOW);
    expect(ok).toEqual({ ok: true, identity: { kind: "front_door", namespace: "olive-frontdoor", uri: FRONT_DOOR_URI } });
    const cases: [string, Issued, PeerRejectReason][] = [
      ["실행기 인증서", pki.executor(), "identity_mismatch"],
      ["감독 URI의 클라이언트 인증서", pki.executor({ uris: [SUPERVISOR_URI] }), "identity_mismatch"],
      ["대상 id가 front-door인 실행기", pki.executor({ uris: ["spiffe://olive.internal/ns/olive-reader/executor/front-door"] }), "identity_mismatch"],
      ["서버 용도", frontDoor({ ekus: [EKU_SERVER] }), "usage_mismatch"],
      ["두 용도", frontDoor({ ekus: [EKU_SERVER, EKU_CLIENT] }), "usage_mismatch"],
      ["DNS SAN", frontDoor({ dns: ["front-door.olive-frontdoor.svc"] }), "dns_san_mismatch"],
      ["URI 둘", frontDoor({ uris: [FRONT_DOOR_URI, FRONT_DOOR_URI] }), "uri_san_count"],
      ["꼴이 다른 이름", frontDoor({ uris: ["spiffe://olive.internal/ns/olive-frontdoor/frontdoor"] }), "uri_san_malformed"],
    ];
    for (const [label, leaf, reason] of cases) {
      expect([label, checkPeer(peerOf(leaf), { role: "front_door" }, NOW)]).toEqual([label, { ok: false, reason }]);
    }
    expect(checkPeer({ chainVerified: false, facts: readCertificateFacts(frontDoor().der) }, { role: "front_door" }, NOW)).toEqual({ ok: false, reason: "chain_unverified" });
  });

  test("현관 인증서는 실행기 기대·감독 기대에서 identity_mismatch다(행세 불가)", () => {
    expect(checkPeer(peerOf(frontDoor()), { role: "executor" }, NOW)).toEqual({ ok: false, reason: "identity_mismatch" });
    // 서버 용도와 감독 DNS를 지어 넣어도 URI가 현관이면 감독이 아니다.
    const posing = pki.supervisor({ uris: [FRONT_DOOR_URI] });
    expect(checkPeer(peerOf(posing), { role: "supervisor", uri: SUPERVISOR_URI, dnsName: SUPERVISOR_DNS }, NOW)).toEqual({ ok: false, reason: "identity_mismatch" });
    // 클라이언트 용도의 현관 인증서는 감독 기대에서 용도부터 걸린다.
    expect(checkPeer(peerOf(frontDoor()), { role: "supervisor", uri: SUPERVISOR_URI, dnsName: SUPERVISOR_DNS }, NOW)).toEqual({ ok: false, reason: "usage_mismatch" });
  });
});

async function server(withFrontDoor: boolean) {
  const executors: CertifiedExecutorConnection[] = [];
  const doors: CertifiedFrontDoorConnection[] = [];
  const rejected: string[] = [];
  const handle = await startTlsServer({
    host: HOST,
    port: 0,
    material: material(pki.supervisor()),
    now: Date.now,
    onConnection: (c) => executors.push(c),
    ...(withFrontDoor ? { onFrontDoor: (c: CertifiedFrontDoorConnection) => doors.push(c), frontDoorNamespace: "olive-frontdoor" } : {}),
    onRejected: (r) => rejected.push(r),
  });
  cleanup.push(() => handle.close());
  return { handle, executors, doors, rejected };
}

// 맨 tls.connect로 붙는다. 서버가 판정을 마칠 때(위로 넘김·거절·핸드셰이크 실패) 까지 기다린다.
async function attempt(port: number, leaf: Issued, trust = pki.ca.pem, settled: () => boolean): Promise<tls.TLSSocket> {
  const socket = tls.connect({ host: HOST, port, servername: SUPERVISOR_DNS, ca: trust, key: leaf.keyPem, cert: leaf.pem, minVersion: "TLSv1.3" });
  socket.on("error", () => {});
  cleanup.push(() => socket.destroy());
  await until(settled);
  return socket;
}

describe("수신 가르기(같은 포트)", () => {
  test("현관 인증서는 onFrontDoor로만, 실행기 인증서는 onConnection으로만 간다", async () => {
    const s = await server(true);
    await attempt(s.handle.port, frontDoor(), pki.ca.pem, () => s.doors.length === 1);
    await attempt(s.handle.port, pki.executor(), pki.ca.pem, () => s.executors.length === 1);
    expect(s.doors.map((d) => d.frontDoor)).toEqual([{ kind: "front_door", namespace: "olive-frontdoor", uri: FRONT_DOOR_URI }]);
    expect(s.executors.map((e) => e.executor.kind)).toEqual(["executor"]);
    expect(s.doors[0]!.peerNotAfter).toBe(readCertificateFacts(s.doors[0]!.peerCertificate)!.notAfter);
    expect(s.rejected).toEqual([]);
  });

  test("onFrontDoor가 없으면 현관 인증서는 identity_mismatch로 거절되고 실행기 갈래에 들어가지 못한다", async () => {
    const s = await server(false);
    await attempt(s.handle.port, frontDoor(), pki.ca.pem, () => s.rejected.length === 1);
    expect(s.rejected).toEqual(["identity_mismatch"]);
    expect(s.executors).toHaveLength(0);
  });

  test("현관 갈래도 판정 전부를 지난다: 주장만으로는 들어가지 못하고, 꼴이 어긋나면 실행기 판정으로 가서 거절된다", async () => {
    const s = await server(true);
    let tried = 0;
    const settled = (n: number) => () => s.rejected.length + s.doors.length + s.executors.length === n;
    for (const leaf of [
      frontDoor({ dns: ["front-door.olive-frontdoor.svc"] }),
      frontDoor({ ekus: [EKU_CLIENT, EKU_SERVER] }),
      frontDoor({ uris: [FRONT_DOOR_URI, READER_URI] }),
      frontDoor({ uris: ["spiffe://olive.internal/ns/Olive/front-door"] }),
      pki.executor({ uris: ["spiffe://olive.internal/ns/olive-reader/executor/front-door"] }),
    ]) {
      tried += 1;
      await attempt(s.handle.port, leaf, pki.ca.pem, settled(tried));
    }
    expect(s.rejected).toEqual(["dns_san_mismatch", "usage_mismatch", "uri_san_count", "uri_san_malformed"]);
    expect(s.doors).toHaveLength(0);
    // 대상 id가 front-door인 실행기 인증서는 실행기다.
    expect(s.executors.map((e) => e.executor)).toEqual([
      { kind: "executor", namespace: "olive-reader", target: "front-door", uri: "spiffe://olive.internal/ns/olive-reader/executor/front-door" },
    ]);
  });

  test("다른 네임스페이스의 현관 인증서는 판정을 통과해도 identity_mismatch로 거절되고 어느 갈래에도 오지 않는다", async () => {
    const s = await server(true);
    await attempt(s.handle.port, frontDoor({ uris: ["spiffe://olive.internal/ns/olive-other/front-door"] }), pki.ca.pem, () => s.rejected.length === 1);
    expect(s.rejected).toEqual(["identity_mismatch"]);
    expect([s.doors.length, s.executors.length]).toEqual([0, 0]);
    await attempt(s.handle.port, frontDoor(), pki.ca.pem, () => s.doors.length === 1);
    expect(s.doors.map((d) => d.frontDoor.namespace)).toEqual(["olive-frontdoor"]);
  });

  test("onFrontDoor와 frontDoorNamespace는 짝이다: 하나만 있거나 네임스페이스 꼴이 아니면 시작하지 않는다", async () => {
    const base = { host: HOST, port: 0, material: material(pki.supervisor()), now: Date.now, onConnection: () => {} };
    const onFrontDoor = () => {};
    for (const options of [
      { ...base, onFrontDoor },
      { ...base, frontDoorNamespace: "olive-frontdoor" },
      { ...base, onFrontDoor, frontDoorNamespace: "" },
      { ...base, onFrontDoor, frontDoorNamespace: "Olive" },
      { ...base, onFrontDoor, frontDoorNamespace: "olive-frontdoor/front-door" },
    ]) {
      await expect(startTlsServer(options)).rejects.toThrow(TypeError);
    }
  });

  test("다른 발급 기관의 현관 인증서는 핸드셰이크에서 끊겨 어느 갈래에도 오지 않는다", async () => {
    const s = await server(true);
    const foreign = otherCa.executor({ uris: [FRONT_DOOR_URI] });
    const socket = tls.connect({ host: HOST, port: s.handle.port, servername: SUPERVISOR_DNS, ca: pki.ca.pem, key: foreign.keyPem, cert: foreign.pem, minVersion: "TLSv1.3" });
    socket.on("error", () => {});
    cleanup.push(() => socket.destroy());
    let closed = false;
    socket.once("close", () => (closed = true));
    await until(() => closed);
    expect([s.doors.length, s.executors.length]).toEqual([0, 0]);
  });
});

test("실행기는 현관 인증서를 낸 서버를 감독으로 받지 않는다(서버 용도·감독 DNS를 지어 넣어도)", async () => {
  const posing = pki.supervisor({ uris: [FRONT_DOOR_URI] });
  const s = tls.createServer({ key: posing.keyPem, cert: posing.pem, ca: pki.ca.pem, requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" });
  s.on("tlsClientError", () => {});
  s.on("secureConnection", (socket) => socket.on("error", () => {}));
  await new Promise<void>((r) => s.listen(0, HOST, () => r()));
  cleanup.push(() => new Promise<void>((r) => s.close(() => r())));
  const client = createTlsClient({
    address: HOST,
    port: (s.address() as { port: number }).port,
    supervisorDnsName: SUPERVISOR_DNS,
    supervisorUri: SUPERVISOR_URI,
    material: material(pki.executor()),
    now: Date.now,
  });
  cleanup.push(() => client.close());
  let failure = "connected";
  try {
    (await client.connect()).socket.destroy();
  } catch (error) {
    if (!(error instanceof TlsConnectError)) throw error;
    const f = error.failure;
    failure = f.kind === "peer_rejected" ? `peer_rejected:${f.reason}` : f.kind;
  }
  expect(failure).toBe("peer_rejected:identity_mismatch");
});
