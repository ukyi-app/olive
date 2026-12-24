// upstream 둘(Kubernetes API 서버, 로그·지표의 vmauth)에 GET 하나를 보내고 답을 받는다. 토큰과 CA는 kubelet이 갈아 끼우는 파일이라 요청마다 다시 읽고, 토큰은 API 서버에만 보낸다.
// 실패는 이름으로만 돌려준다. 오류 글과 응답 본문에는 토큰이나 객체 값이 들 수 있어 어디에도 싣지 않는다.
export const UPSTREAM_MAX_BYTES = 2 * 1024 * 1024;

export type UpstreamFailure =
  // 중계의 토큰·CA 파일을 읽지 못했거나 꼴이 틀렸다. 보내기 전이다.
  | { readonly code: "relay_not_ready"; readonly reason: "token_unreadable" | "ca_unreadable" }
  | { readonly code: "upstream_timeout" }
  | { readonly code: "upstream_failed"; readonly reason: "network" | "redirect" | "status" | "unauthorized"; readonly status?: number }
  // API 서버가 중계의 역할(RBAC)로는 읽을 수 없다고 했다. 중계의 거절(forbidden)과 다르다: 배포가 어긋났다는 뜻이다.
  | { readonly code: "upstream_forbidden" }
  | { readonly code: "upstream_rejected" }
  | { readonly code: "not_found" }
  | { readonly code: "cursor_expired" }
  | { readonly code: "too_large"; readonly reason: "upstream_bytes" }
  | { readonly code: "blocked"; readonly reason: "not_json" };

export type UpstreamResult = { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly failure: UpstreamFailure };

export interface UpstreamOptions {
  readonly apiUrl: string;
  readonly tokenFile: string;
  readonly caFile: string;
  readonly readText: (path: string) => Promise<string>;
}

export interface Upstream {
  get(path: string, signal: AbortSignal): Promise<UpstreamResult>;
  ready(): Promise<boolean>;
}

// lines는 줄마다 JSON 객체 하나인 글(application/stream+json)이다. 다 왔는지는 읽는 쪽이 줄 끝으로 본다.
export type SignalBody = { readonly format: "json"; readonly value: unknown } | { readonly format: "lines"; readonly text: string };
export type SignalResult = { readonly ok: true; readonly body: SignalBody } | { readonly ok: false; readonly failure: UpstreamFailure };

type Failed = { readonly ok: false; readonly failure: UpstreamFailure };
const failed = (failure: UpstreamFailure): Failed => ({ ok: false, failure });

function statusFailure(status: number): UpstreamFailure {
  if (status >= 300 && status < 400) return { code: "upstream_failed", reason: "redirect", status };
  if (status === 401) return { code: "upstream_failed", reason: "unauthorized", status };
  if (status === 400) return { code: "upstream_rejected" };
  if (status === 403) return { code: "upstream_forbidden" };
  if (status === 404) return { code: "not_found" };
  if (status === 410) return { code: "cursor_expired" };
  return { code: "upstream_failed", reason: "status", status };
}

// VictoriaLogs는 틀린 질의에 400, VictoriaMetrics는 400과 422를 준다. 404는 객체가 없다는 뜻이 아니라 주소가 틀린 것이다.
function signalStatusFailure(status: number): UpstreamFailure {
  if (status === 400 || status === 422) return { code: "upstream_rejected" };
  return { code: "upstream_failed", reason: status >= 300 && status < 400 ? "redirect" : "status", status };
}

type Received = { readonly ok: true; readonly type: string; readonly bytes: Buffer } | Failed;

async function receive(url: string, init: BunFetchRequestInit, onStatus: (status: number) => UpstreamFailure, signal: AbortSignal): Promise<Received> {
  const chunks: Uint8Array[] = [];
  try {
    // 다시 쓰는 연결이 없어야 바뀐 CA가 다음 요청부터 선다.
    const response = await fetch(url, { ...init, method: "GET", redirect: "manual", keepalive: false, signal });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return failed(onStatus(response.status));
    }
    // 압축을 푼 뒤의 크기를 센다. content-length는 믿지 않는다.
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > UPSTREAM_MAX_BYTES) return failed({ code: "too_large", reason: "upstream_bytes" });
      chunks.push(chunk);
    }
    return { ok: true, type: (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase(), bytes: Buffer.concat(chunks) };
  } catch {
    // 200 뒤에 연결이 끊겨도 여기로 온다. 받은 데까지만 온전한 답처럼 넘기지 않는다.
    return failed(signal.aborted ? { code: "upstream_timeout" } : { code: "upstream_failed", reason: "network" });
  }
}

const textOf = (bytes: Buffer): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

// 주소는 배포가 정한 하나이고 경로는 signals-request.ts가 만든 것만 온다. 토큰도 부른 쪽의 머리도 싣지 않는다.
export async function getSignals(origin: string, path: string, signal: AbortSignal): Promise<SignalResult> {
  const received = await receive(`${origin}${path}`, { headers: { accept: "application/json, application/stream+json", "accept-encoding": "identity" } }, signalStatusFailure, signal);
  if (!received.ok) return received;
  try {
    if (received.type === "application/stream+json") return { ok: true, body: { format: "lines", text: textOf(received.bytes) } };
    if (received.type === "application/json") return { ok: true, body: { format: "json", value: JSON.parse(textOf(received.bytes)) } };
  } catch {
    // 글자나 JSON이 깨졌으면 아래의 다른 형식과 같다.
  }
  return failed({ code: "blocked", reason: "not_json" });
}

export function createUpstream(options: UpstreamOptions): Upstream {
  const token = async (): Promise<string | null> => {
    try {
      const text = (await options.readText(options.tokenFile)).trim();
      return /^[\x21-\x7e]{1,16384}$/.test(text) ? text : null;
    } catch {
      return null;
    }
  };
  const ca = async (): Promise<string | null> => {
    try {
      const text = await options.readText(options.caFile);
      return text.includes("-----BEGIN CERTIFICATE-----") ? text : null;
    } catch {
      return null;
    }
  };

  return {
    async ready() {
      return (await token()) !== null && (await ca()) !== null;
    },
    async get(path, signal) {
      const bearer = await token();
      if (bearer === null) return failed({ code: "relay_not_ready", reason: "token_unreadable" });
      const trust = await ca();
      if (trust === null) return failed({ code: "relay_not_ready", reason: "ca_unreadable" });
      const received = await receive(
        `${options.apiUrl}${path}`,
        {
          headers: { authorization: `Bearer ${bearer}`, accept: "application/json", "accept-encoding": "identity" },
          // rejectUnauthorized를 적어 두지 않으면 NODE_TLS_REJECT_UNAUTHORIZED=0이 검증을 끈다.
          tls: { ca: trust, rejectUnauthorized: true },
        },
        statusFailure,
        signal,
      );
      if (!received.ok) return received;
      if (received.type !== "application/json") return failed({ code: "blocked", reason: "not_json" });
      try {
        return { ok: true, body: JSON.parse(textOf(received.bytes)) };
      } catch {
        return failed({ code: "blocked", reason: "not_json" });
      }
    },
  };
}
