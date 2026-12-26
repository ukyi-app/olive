// 자격 없이 GitHub의 공개 자료를 받는 한 자리. 작성 역할의 원본 받기와 격리 읽기의 수집기가 함께 쓴다.
// 나가는 길은 CONNECT 프록시 하나이고 자격을 보내지 않는다. 받은 내용이 맞는지는 부르는 쪽이 본다.

export interface GetLimits {
  // 연결부터 마지막 바이트까지.
  readonly deadlineMs: number;
  readonly bytes: number;
}

export type GetRejection =
  // 아무것도 보내지 않았다.
  | "proxy_invalid"
  // CONNECT가 열리지 않았다. Bun이 프록시의 상태를 알려 주지 않아 거절(403)과 잠깐의 장애(503)를 가르지 못한다.
  | "proxy_refused"
  | "redirected" | "not_found" | "http_rejected" | "encoded" | "too_large"
  | "unavailable" | "network" | "timed_out" | "cancelled";

// code는 HTTP 상태나 오류 코드다. 거절의 headers는 응답의 머리를 보고 거절했을 때만 있다.
export type Got = { readonly ok: true; readonly bytes: Uint8Array; readonly headers: Headers } | { readonly ok: false; readonly reason: GetRejection; readonly code: string | null; readonly headers: Headers | null };
const rejected = (reason: GetRejection, code: string | null = null, headers: Headers | null = null) => ({ ok: false, reason, code, headers }) as const;

class Refusal extends Error {
  constructor(readonly reason: GetRejection, readonly code: string | null = null, readonly headers: Headers | null = null) {
    super(reason);
  }
}

// "소유 계정/저장소".
export const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export interface GetOptions {
  // http://<호스트>:<포트>
  readonly proxy: string;
  readonly limits: GetLimits;
  readonly headers?: Readonly<Record<string, string>>;
  // 시스템이 믿는 발급 기관 대신 쓸 PEM.
  readonly ca?: string | undefined;
}

export async function getPublic(url: `https://${"api" | "codeload"}.github.com/${string}`, { proxy, limits, headers = {}, ca }: GetOptions, signal: AbortSignal): Promise<Got> {
  if (!isProxy(proxy)) return rejected("proxy_invalid");

  const stop = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, limits.deadlineMs);
  try {
    const response = await fetch(url, {
      proxy,
      headers,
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
    return { ok: true, bytes: await readBody(response, limits.bytes), headers: response.headers };
  } catch (error) {
    if (error instanceof Refusal) return rejected(error.reason, error.code, error.headers);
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
  const refuse = (reason: GetRejection): never => {
    throw new Refusal(reason, String(status), headers);
  };
  if (status >= 300 && status < 400) refuse("redirected");
  if (status === 404 || status === 410) refuse("not_found");
  if (status === 408 || status === 425 || status === 429 || status >= 500) refuse("unavailable");
  if (status !== 200) refuse("http_rejected");
  if (headers.has("content-encoding")) refuse("encoded");
  if (Number(headers.get("content-length")) > max) refuse("too_large");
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
