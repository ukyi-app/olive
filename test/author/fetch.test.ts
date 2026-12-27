// 받기: 진짜 CONNECT 프록시와 TLS 서버를 이 프로세스에 띄워 보고, 나간 바이트와 거절의 까닭을 견준다. 바깥 네트워크는 쓰지 않는다.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import * as net from "node:net";
import * as tls from "node:tls";
import { FETCH_LIMITS, type FetchLimits, fetchArchive, type SourceRequest } from "../../src/author/fetch.ts";
import { list, readText } from "../files.ts";
import { makePki } from "../transport/certs.ts";

const [HOST, COMMIT] = ["codeload.github.com", "c".repeat(40)];
const pki = makePki("test-ca");
const [trusted, elsewhere] = [pki.supervisor({ dns: [HOST] }), pki.supervisor({ dns: ["example.org"] })];

type Answer = (socket: net.Socket) => void;
const send = (head: string, body: string | Uint8Array = ""): Answer => (socket) => {
  socket.write(`HTTP/1.1 ${head}\r\n\r\n`);
  socket.write(body);
};
const OPEN_ENDED = "200 OK\r\nConnection: close";
// 시험마다 바꾸는 것과 본 것.
const fresh = () => ({ answer: send("200 OK\r\nContent-Length: 5", "bytes"), connect: null as Answer | null, certificate: trusted, connects: [] as string[], requests: [] as string[], closed: 0 });
let now = fresh();
beforeEach(() => void (now = fresh()));

const headThen = (socket: net.Socket, use: (head: string) => void) => {
  let seen = "";
  const read = (chunk: Buffer) => {
    seen += chunk.toString("latin1");
    if (!seen.includes("\r\n\r\n")) return;
    socket.off("data", read);
    use(seen);
  };
  socket.on("data", read).on("error", () => {});
};
const origin = tls.createServer({ SNICallback: (_, done) => done(null, tls.createSecureContext({ key: now.certificate.keyPem, cert: now.certificate.pem })) }, (socket) => {
  socket.on("close", () => now.closed++);
  headThen(socket, (head) => {
    now.requests.push(head);
    now.answer(socket);
  });
});
const proxy = net.createServer((client) =>
  headThen(client, (head) => {
    // 개발 기계에는 새로 열린 포트마다 GET을 보내 보는 도구가 있다.
    if (!head.startsWith("CONNECT ")) return client.destroy();
    now.connects.push(head.split("\r\n")[0]!);
    if (now.connect !== null) return now.connect(client);
    const upstream = net.connect(portOf(origin), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  }),
);
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;
beforeAll(async () => {
  for (const server of [origin, proxy]) await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterAll(() => [origin, proxy].forEach((server) => server.close()));

const get = (over: Partial<SourceRequest> = {}, limits: Partial<FetchLimits> = {}, signal: AbortSignal = new AbortController().signal) =>
  fetchArchive({ repository: "acme/smoke", commit: COMMIT, proxy: `http://127.0.0.1:${portOf(proxy)}`, ...over }, signal, { ca: pki.ca.pem, limits: { ...FETCH_LIMITS, deadlineMs: 5_000, ...limits } });
const why = async (...args: Parameters<typeof get>) => {
  const got = await get(...args);
  return got.ok ? "ok" : [got.reason, got.code];
};

test("받기: 프록시에 CONNECT 하나로 나가고, 정한 주소를 자격 없이 부르고, 받은 바이트를 그대로 준다", async () => {
  expect(await get()).toEqual({ ok: true, bytes: Buffer.from("bytes") });
  expect(now.connects).toEqual([`CONNECT ${HOST}:443 HTTP/1.1`]);
  expect(now.requests).toHaveLength(1);
  const [line, ...headers] = now.requests[0]!.trimEnd().split("\r\n");
  expect(line).toBe(`GET /acme/smoke/tar.gz/${COMMIT} HTTP/1.1`);
  expect(headers.map((header) => header.split(":")[0]!.toLowerCase()).sort()).toEqual(["accept", "host", "user-agent"]);
});

test("받기: 틀린 인자와 이미 온 취소는 아무것도 보내지 않고 거절한다", async () => {
  for (const repository of ["acme", "acme/..", "acme/smoke/x", "acme/smoke?x", "../acme", "acme/smoke\n"]) expect([repository, await why({ repository })]).toEqual([repository, ["repository_invalid", null]]);
  for (const commit of ["main", "C".repeat(40)]) expect([commit, await why({ commit })]).toEqual([commit, ["commit_invalid", null]]);
  for (const bad of ["", "https://127.0.0.1:1", "http://user:pass@127.0.0.1:1", "http://127.0.0.1:1/path"]) expect([bad, await why({ proxy: bad })]).toEqual([bad, ["proxy_invalid", null]]);
  expect(await why({}, {}, AbortSignal.abort())).toEqual(["cancelled", null]);
  expect(now.connects).toEqual([]);
});

test.each([
  ["302 Found", "redirected"], ["304 Not Modified", "redirected"], ["404 Not Found", "not_found"], ["410 Gone", "not_found"], ["429 Too Many Requests", "unavailable"],
  ["503 Unavailable", "unavailable"], ["401 Unauthorized", "http_rejected"], ["403 Forbidden", "http_rejected"], ["206 Partial Content", "http_rejected"],
])("받기: 응답이 %s이면 %s이고 다시 부르지 않는다", async (status, reason) => {
  now.answer = send(`${status}\r\nLocation: https://${HOST}/other\r\nContent-Length: 0`);
  expect(await why()).toEqual([reason, status.slice(0, 3)]);
  expect(now.requests).toHaveLength(1);
});

test("받기: 한 겹 더 눌린 응답, 열리지 않는 CONNECT, 닿지 않는 프록시, 끊긴 본문, 다른 이름의 인증서를 가른다", async () => {
  now.answer = send("200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 25", Bun.gzipSync(Buffer.from("bytes")));
  expect(await why()).toEqual(["encoded", "200"]);
  // Bun은 CONNECT의 상태를 알려 주지 않는다. 허용 목록의 거절과 잠깐의 장애가 같은 값이다.
  for (const status of ["403 Forbidden", "503 Service Unavailable"]) {
    now.connect = send(`${status}\r\nContent-Length: 0`);
    expect([status, await why()]).toEqual([status, ["proxy_refused", "ERR_PROXY_TUNNEL"]]);
  }
  now.connect = null;
  expect(await why({ proxy: "http://127.0.0.1:1" })).toEqual(["network", "ECONNREFUSED"]);
  now.answer = (socket) => (send("200 OK\r\nContent-Length: 500", "abc")(socket), socket.end());
  expect(await why()).toEqual(["network", "ECONNRESET"]);
  Object.assign(now, { certificate: elsewhere, requests: [] });
  expect(await why()).toEqual(["network", "ERR_TLS_CERT_ALTNAME_INVALID"]);
  expect(now.requests).toEqual([]);
});

test("받기: 바이트의 상한은 꼭 맞으면 받고 하나 넘으면 거절한다", async () => {
  expect(await why({}, { bytes: 5 })).toBe("ok");
  expect(await why({}, { bytes: 4 })).toEqual(["too_large", "200"]);
});

test.each([
  [OPEN_ENDED, ["too_large", null]], ["200 OK\r\nContent-Length: 999999999", ["too_large", "200"]], ["404 Not Found\r\nConnection: close", ["not_found", "404"]],
])("받기: 끝없이 쏟아지는 응답(%j)은 거절하고 연결을 닫는다", async (head, expected) => {
  let sent = 0;
  now.answer = (socket) => {
    send(head)(socket);
    const push = () => {
      while (!socket.destroyed && socket.write(Buffer.alloc(65_536))) sent += 65_536;
      if (!socket.destroyed) socket.once("drain", push);
    };
    push();
  };
  expect(await why({}, { bytes: 1_000_000 })).toEqual(expected as [never, string]);
  for (let tries = 0; now.closed === 0 && tries < 200; tries++) await Bun.sleep(10);
  expect(now.closed).toBe(1);
  expect(sent).toBeLessThan(64 * 1024 * 1024);
});

test.each<[string, () => unknown]>([
  ["CONNECT에 답하지 않는 프록시", () => (now.connect = () => {})],
  ["머리를 보내지 않는 서버", () => (now.answer = () => {})],
  ["본문을 멈춘 서버", () => (now.answer = send("200 OK\r\nContent-Length: 500", "abc"))],
  ["한 바이트씩 끝없이 보내는 서버", () => (now.answer = (socket) => {
    send(OPEN_ENDED)(socket);
    const drip = setInterval(() => socket.write("x"), 20);
    socket.on("close", () => clearInterval(drip));
  })],
])("받기: %s은(는) 전체 기한과 취소에서 끝난다", async (_, arrange) => {
  arrange();
  const started = performance.now();
  expect(await why({}, { deadlineMs: 200 })).toEqual(["timed_out", null]);
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 200);
  expect(await why({}, {}, cancel.signal)).toEqual(["cancelled", null]);
  expect(performance.now() - started).toBeLessThan(3_000);
  expect(now.connects).toHaveLength(2);
});

test("받기: src/author/, src/reader/, src/claude/, src/github/에서 네트워크에 닿는 곳은 github/get.ts의 한 부름이다", async () => {
  const calls: string[] = [];
  for (const path of await list("src/{author,reader,claude,github}/**/*.ts")) {
    const code = (await readText(path)).replaceAll(/^\s*\/\/.*$/gm, "");
    for (const [found] of code.matchAll(/(?<![.\w])fetch\(|\bBun\.(?:connect|listen|serve|udpSocket)\b|\bnode:(?:http|https|http2|tls|net|dgram)\b|\bWebSocket\b/g)) calls.push(`${path} ${found}`);
  }
  expect(calls).toEqual(["src/github/get.ts fetch("]);
});
