// Kubernetes API 서버에 GET 하나를 보내고 JSON을 받는다. 토큰과 CA는 kubelet이 갈아 끼우는 파일이라 요청마다 다시 읽는다.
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

const failed = (failure: UpstreamFailure): UpstreamResult => ({ ok: false, failure });

function statusFailure(status: number): UpstreamFailure {
  if (status >= 300 && status < 400) return { code: "upstream_failed", reason: "redirect", status };
  if (status === 401) return { code: "upstream_failed", reason: "unauthorized", status };
  if (status === 400) return { code: "upstream_rejected" };
  if (status === 403) return { code: "upstream_forbidden" };
  if (status === 404) return { code: "not_found" };
  if (status === 410) return { code: "cursor_expired" };
  return { code: "upstream_failed", reason: "status", status };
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
      let response: Response;
      const chunks: Uint8Array[] = [];
      try {
        response = await fetch(`${options.apiUrl}${path}`, {
          method: "GET",
          redirect: "manual",
          // 다시 쓰는 연결이 없어야 바뀐 CA가 다음 요청부터 선다.
          keepalive: false,
          signal,
          headers: { authorization: `Bearer ${bearer}`, accept: "application/json", "accept-encoding": "identity" },
          // rejectUnauthorized를 적어 두지 않으면 NODE_TLS_REJECT_UNAUTHORIZED=0이 검증을 끈다.
          tls: { ca: trust, rejectUnauthorized: true },
        });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          return failed(statusFailure(response.status));
        }
        // 압축을 푼 뒤의 크기를 센다. content-length는 믿지 않는다.
        let size = 0;
        for await (const chunk of response.body ?? []) {
          size += chunk.byteLength;
          if (size > UPSTREAM_MAX_BYTES) return failed({ code: "too_large", reason: "upstream_bytes" });
          chunks.push(chunk);
        }
      } catch {
        return failed(signal.aborted ? { code: "upstream_timeout" } : { code: "upstream_failed", reason: "network" });
      }
      if (!/^application\/json\s*(?:;|$)/i.test(response.headers.get("content-type") ?? "")) return failed({ code: "blocked", reason: "not_json" });
      try {
        return { ok: true, body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) };
      } catch {
        return failed({ code: "blocked", reason: "not_json" });
      }
    },
  };
}
