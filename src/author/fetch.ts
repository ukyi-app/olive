// 공개 저장소의 커밋 하나를 codeload.github.com에서 압축본으로 받는다. src/author/에서 밖으로 나가는 곳은 여기 하나다.
// 나가는 길은 CONNECT 프록시 하나이고 자격을 보내지 않는다. 받은 바이트가 맞는지는 archive.ts와 workspace.ts가 본다.
import { GIT_SHA } from "./git-object.ts";

export interface FetchLimits {
  // 연결부터 마지막 바이트까지.
  readonly deadlineMs: number;
  readonly bytes: number;
}
export const FETCH_LIMITS: FetchLimits = { deadlineMs: 120_000, bytes: 32 * 1024 * 1024 };

export interface SourceRequest {
  // "소유 계정/저장소".
  readonly repository: string;
  readonly commit: string;
  // http://<호스트>:<포트>
  readonly proxy: string;
}

export type FetchRejection =
  // 아무것도 보내지 않았다.
  | "repository_invalid" | "commit_invalid" | "proxy_invalid"
  // CONNECT가 열리지 않았다. Bun이 프록시의 상태를 알려 주지 않아 거절(403)과 잠깐의 장애(503)를 가르지 못한다.
  | "proxy_refused"
  | "redirected" | "not_found" | "http_rejected" | "encoded" | "too_large"
  | "unavailable" | "network" | "timed_out" | "cancelled";

// code는 HTTP 상태나 오류 코드다.
export type Fetched = { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly reason: FetchRejection; readonly code: string | null };
const rejected = (reason: FetchRejection, code: string | null = null) => ({ ok: false, reason, code }) as const;

class Refusal extends Error {
  constructor(readonly reason: FetchRejection, readonly code: string | null = null) {
    super(reason);
  }
}

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

// ca는 시스템이 믿는 발급 기관 대신 쓸 PEM이다.
export async function fetchArchive({ repository, commit, proxy }: SourceRequest, signal: AbortSignal, { limits = FETCH_LIMITS, ca }: { readonly limits?: FetchLimits; readonly ca?: string } = {}): Promise<Fetched> {
  if (!REPOSITORY.test(repository)) return rejected("repository_invalid");
  if (!GIT_SHA.test(commit)) return rejected("commit_invalid");
  if (!isProxy(proxy)) return rejected("proxy_invalid");

  const stop = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, limits.deadlineMs);
  try {
    const response = await fetch(`https://codeload.github.com/${repository}/tar.gz/${commit}`, {
      proxy,
      redirect: "manual",
      credentials: "omit",
      // Bun이 본문을 스스로 풀면 상한을 푼 크기로 재게 된다.
      decompress: false,
      keepalive: false,
      // 적지 않으면 NODE_TLS_REJECT_UNAUTHORIZED=0이 검증을 끈다.
      tls: { rejectUnauthorized: true, ...(ca === undefined ? {} : { ca }) },
      signal: AbortSignal.any([signal, stop.signal]),
    });
    checkResponse(response, limits.bytes);
    return { ok: true, bytes: await readBody(response, limits.bytes) };
  } catch (error) {
    if (error instanceof Refusal) return rejected(error.reason, error.code);
    if (signal.aborted) return rejected("cancelled");
    if (timedOut) return rejected("timed_out");
    const { code } = error as { code?: unknown };
    return rejected(code === "ERR_PROXY_TUNNEL" ? "proxy_refused" : "network", typeof code === "string" ? code : null);
  } finally {
    clearTimeout(timer);
    // 거절한 응답의 나머지를 받지 않고 연결을 닫는다.
    stop.abort();
  }
}

// 빈 글을 fetch에 주면 프록시 없이 곧바로 나간다.
function isProxy(text: string): boolean {
  const url = URL.parse(text);
  // origin과 견주면 자격, 경로, 질의, 조각이 든 주소가 모두 걸린다.
  return url !== null && url.protocol === "http:" && url.href === `${url.origin}/`;
}

function checkResponse({ status, headers }: Response, max: number): void {
  const code = String(status);
  if (status >= 300 && status < 400) throw new Refusal("redirected", code);
  if (status === 404 || status === 410) throw new Refusal("not_found", code);
  if (status === 408 || status === 425 || status === 429 || status >= 500) throw new Refusal("unavailable", code);
  if (status !== 200) throw new Refusal("http_rejected", code);
  if (headers.has("content-encoding")) throw new Refusal("encoded", code);
  if (Number(headers.get("content-length")) > max) throw new Refusal("too_large", code);
}

// Bun은 읽지 않은 본문도 계속 받아 메모리에 쌓는다. 오는 대로 세고 상한에서 끊는다.
async function readBody(response: Response, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > max) throw new Refusal("too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}
