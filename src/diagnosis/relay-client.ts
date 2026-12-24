// 관측 중계에 묻는 단 한 자리. fetch가 아니라 node:http를 쓴다: Bun의 fetch는 환경의 프록시로 나갈 수 있다.
import { request } from "node:http";
import type { Fetched } from "./connector.ts";

export function fetchRelay(relayUrl: string, target: string, maxBytes: number, timeoutMs: number): Promise<Fetched> {
  const { hostname, port } = new URL(relayUrl);
  return new Promise((resolve) => {
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    const done = (result: Fetched) => {
      clearTimeout(timer);
      resolve(result);
      asked.destroy();
    };
    const asked = request({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port), path: target, method: "GET", headers: { host: `${hostname}:${port}`, accept: "application/json" }, agent: false }, (response) => {
      response.on("data", (chunk: Uint8Array) => {
        bytes += chunk.length;
        chunks.push(chunk);
        if (bytes > maxBytes) done({ ok: false, code: "answer_too_large", bytes });
      });
      response.on("end", () => done({ ok: true, status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), bytes }));
      response.on("error", () => done({ ok: false, code: "unreachable", bytes }));
    });
    // 연결부터 답의 끝까지의 상한이다. 조금씩 흘리는 답도 끊는다.
    const timer = setTimeout(() => done({ ok: false, code: "no_answer", bytes }), timeoutMs);
    asked.on("error", () => done({ ok: false, code: "unreachable", bytes }));
    asked.end();
  });
}
