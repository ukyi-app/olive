// 시험용 가짜 vmauth. 답의 꼴은 고정한 판의 소스를 따른다.
// 로그: VictoriaLogs v1.53.0 app/vlselect/logsql/logsql.go(appendJSONRow: 값은 모두 문자열, 줄마다 \n)와 hits_response.qtpl.
// 지표: VictoriaMetrics v1.156.0 app/vmselect/prometheus/query_response.qtpl, query_range_response.qtpl. isPartial은 cluster 판의 같은 파일에만 있다.
import { createServer, type Socket } from "node:net";
import type { SeenRequest } from "./fake-api.ts";

export interface FakeVmauth {
  readonly url: string;
  readonly requests: SeenRequest[];
  answer: (request: SeenRequest) => Response | Promise<Response>;
  close(): Promise<void>;
}

export function startFakeVmauth(): FakeVmauth {
  const requests: SeenRequest[] = [];
  const fake = { requests, answer: (() => new Response("", { status: 500 })) as FakeVmauth["answer"] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    development: false,
    idleTimeout: 30,
    fetch(request) {
      const url = new URL(request.url);
      // 중계가 묻는 경로에 "/"는 없다. 새 포트를 찾아 `GET /`를 보내는 프로그램의 요청이라 세지 않는다(fake-api.ts의 isStranger).
      if (url.pathname === "/") return new Response(null, { status: 404 });
      const seen = { method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, signal: request.signal };
      requests.push(seen);
      return fake.answer(seen);
    },
  });
  return Object.assign(fake, { url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) });
}

// 요청 줄을 받아 정한 글을 그대로 보내고 연결을 닫는다. 200 뒤에 끊긴 응답은 HTTP 서버 API로 만들 수 없고, Bun.serve는 16KiB가 넘는 요청 줄을 받지 않는다(실제 upstream인 Go 서버의 기본은 1MiB다).
export async function startRawUpstream(payload: (line: string) => string): Promise<{ readonly url: string; close(): void }> {
  const server = createServer((socket: Socket) => {
    socket.on("error", () => {});
    let head = "";
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (head.includes("\r\n\r\n")) socket.write(payload(head.slice(0, head.indexOf("\r\n"))), () => socket.destroySoon());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { url: `http://127.0.0.1:${typeof address === "object" ? address!.port : 0}`, close: () => server.close() };
}

export const lines = (...rows: readonly Readonly<Record<string, string>>[]) =>
  new Response(rows.map((row) => `${JSON.stringify(row)}\n`).join(""), { headers: { "content-type": "application/stream+json" } });
export const hits = (...series: readonly object[]) => Response.json({ hits: series });
export const vector = (...result: readonly object[]) => Response.json({ status: "success", data: { resultType: "vector", result }, stats: { seriesFetched: "1", executionTimeMsec: 1 } });
export const matrix = (...result: readonly object[]) => Response.json({ status: "success", data: { resultType: "matrix", result }, stats: { seriesFetched: "1", executionTimeMsec: 1 } });
