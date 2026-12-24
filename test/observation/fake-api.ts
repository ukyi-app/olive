// 시험용 가짜 Kubernetes API 서버(루프백 TLS)와, 요청 줄을 그대로 보내는 HTTP 클라이언트.
// 클라이언트가 fetch가 아닌 까닭: fetch는 점 경로와 절대 URL을 보내기 전에 풀어 버려 우회 요청을 만들 수 없다.
import { connect } from "node:net";
import { issue, makePki, type Pki } from "../transport/certs.ts";

export interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Headers;
  // 중계가 연결을 끊으면 선다.
  readonly signal: AbortSignal;
}

export interface FakeApi {
  readonly url: string;
  readonly ca: string;
  readonly requests: SeenRequest[];
  // 답을 정한다. 요청마다 불린다.
  answer: (request: SeenRequest) => Response | Promise<Response>;
  close(): Promise<void>;
}

export const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, init);

export async function startFakeApi(pki: Pki = makePki()): Promise<FakeApi> {
  const now = Date.now();
  const leaf = issue({
    subject: "kube-apiserver",
    issuer: pki.ca,
    notBefore: new Date(now - 3_600_000),
    notAfter: new Date(now + 3_600_000),
    ekus: ["1.3.6.1.5.5.7.3.1"],
    ips: [Uint8Array.of(127, 0, 0, 1)],
  });
  const requests: SeenRequest[] = [];
  const api = { requests, answer: (() => json({}, { status: 500 })) as FakeApi["answer"] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    development: false,
    idleTimeout: 30,
    tls: { cert: leaf.pem, key: leaf.keyPem },
    fetch(request) {
      const url = new URL(request.url);
      const seen = { method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, signal: request.signal };
      requests.push(seen);
      return api.answer(seen);
    },
  });
  return Object.assign(api, { url: `https://127.0.0.1:${server.port}`, ca: pki.ca.pem, close: () => server.stop(true) });
}

// 중계는 0.0.0.0의 빈 포트에서 듣는다. 새로 열린 포트마다 `GET /`를 보내 보는 프로그램이 도는 기계에서는 시험이 보내지 않은 요청의 기록도 온다.
// 그 요청의 Host는 시험이 정한 이름이 아니라서 늘 이 까닭으로 거절된다. 줄 수나 차례를 보는 시험은 이 줄을 뺀다.
export const isStranger = ({ reason }: { readonly reason: string | null }): boolean => reason === "host_not_allowed";

export interface RawReply {
  readonly status: number;
  readonly body: string;
}

// 머리를 받은 그대로 보낸다. host를 null로 주면 Host를 넣지 않는다.
export function send(port: number, line: string, headers: readonly string[], body = ""): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = connect(port, "127.0.0.1", () => socket.write([line, ...headers, "Connection: close", "", body].join("\r\n")));
    socket.setEncoding("utf8");
    socket.setTimeout(20_000, () => socket.destroy(new Error("답이 없다")));
    socket.on("data", (chunk) => (text += chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      const at = text.indexOf("\r\n\r\n");
      const head = text.slice(0, at);
      const raw = text.slice(at + 4);
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), body: /transfer-encoding: chunked/i.test(head) ? unchunk(raw) : raw });
    });
  });
}

function unchunk(raw: string): string {
  const bytes = Buffer.from(raw);
  const out: Buffer[] = [];
  for (let at = 0; at < bytes.length; ) {
    const end = bytes.indexOf("\r\n", at);
    const size = Number.parseInt(bytes.subarray(at, end).toString(), 16);
    if (!(size > 0)) break;
    out.push(bytes.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
  return Buffer.concat(out).toString();
}
