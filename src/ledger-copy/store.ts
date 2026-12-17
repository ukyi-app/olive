// 장부 사본 작업이 R2(S3 호환 API)에 닿는 포트와 그 Bun 구현. 새 의존성 없이 Bun 내장 S3 클라이언트(Bun.S3Client, SigV4 서명)를 쓴다.
// 목록 응답의 XML은 Bun이 읽는다(이 저장소에 XML 파서를 두지 않는다).
//
// 실패는 닫힌 이름(StoreFailure)으로만 돌려준다. Bun의 S3Error 글과 code에는 상대가 보낸 글이 그대로 들어 있어 기록에 싣지 않는다.
// 함정: 올리기는 메모리의 바이트(Uint8Array)로만 부른다. Bun 1.4.5는 Bun.file을 넘기면 partSize(기본 5MiB)를 넘는 파일을
// multipart로 올린다(끊기면 미완 업로드가 버킷에 남는다). 바이트를 넘기면 크기와 상관없이 PUT 한 번이다(128MiB까지 실측,
// test/ledger-copy/r2.test.ts가 가짜 수신점에서 POST가 없음을 본다). PUT 한 번은 다 받거나 객체가 없거나 둘 중 하나다.
export type StoreFailure =
  // 자격·서명이 거절됐다(AccessDenied·InvalidAccessKeyId·SignatureDoesNotMatch 등).
  | "auth"
  // 버킷이 없다(설정의 버킷 이름).
  | "no_bucket"
  // 객체가 없다(되읽기).
  | "not_found"
  // 연결이 안 되거나 중간에 끊겼다.
  | "network"
  // 기한 안에 끝나지 않았다(upload.ts가 정한다).
  | "timeout"
  // 그 밖의 거절·서버 오류.
  | "other";

export type StoreResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: StoreFailure };

export interface ObjectDigest {
  // 읽은 바이트 수. limit를 넘으면 limit + 1에서 멈춘다.
  readonly bytes: number;
  readonly sha256: string;
}

export interface ObjectStore {
  put(key: string, data: Uint8Array): Promise<StoreResult<null>>;
  // 객체를 끝까지 읽으며 크기와 sha256을 센다. limit 바이트를 넘으면 더 읽지 않는다.
  digest(key: string, limit: number): Promise<StoreResult<ObjectDigest>>;
  // prefix 아래 키 전부(쪽을 모두 넘긴다).
  list(prefix: string): Promise<StoreResult<string[]>>;
  // 없는 키를 지워도 ok다(S3 의미).
  remove(key: string): Promise<StoreResult<null>>;
}

export interface R2Config {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  // origin 하나(https). 계정 ID가 들어 있어 기록에 싣지 않는다.
  readonly endpoint: string;
  readonly bucket: string;
}

// 자격 폴더의 파일 이름(homelab 차트의 ExternalSecret 키 = Infisical 키).
export const R2_FILES = { accessKeyId: "R2_ACCESS_KEY_ID", secretAccessKey: "R2_SECRET_ACCESS_KEY", endpoint: "R2_ENDPOINT" } as const;

// 자격 파일 셋의 값. 앞뒤 공백·줄바꿈만 떼고, 빈 값·가운데 공백·제어 문자는 거절한다.
// endpoint는 https origin(경로·질의·사용자 정보 없음)만 받는다. 예외로 http://127.0.0.1은 받는다: 시험의 가짜 수신점이고,
// 사본 작업 파드 안에는 루프백 S3가 없어 운영 값으로는 닿을 곳이 없다.
export function r2ConfigOf(values: { readonly accessKeyId: string; readonly secretAccessKey: string; readonly endpoint: string }, bucket: string): R2Config | null {
  const accessKeyId = values.accessKeyId.trim();
  const secretAccessKey = values.secretAccessKey.trim();
  const endpoint = values.endpoint.trim();
  const plain = /^[\x21-\x7e]+$/;
  if (![accessKeyId, secretAccessKey, endpoint].every((value) => plain.test(value))) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !loopback) return null;
  if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  return { accessKeyId, secretAccessKey, endpoint: url.origin, bucket };
}

const AUTH_CODES = new Set(["AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch", "Unauthorized", "InvalidToken", "ExpiredToken", "RequestTimeTooSkewed"]);
const NETWORK_CODES = new Set(["ConnectionRefused", "ConnectionClosed", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "FailedToOpenSocket", "UnexpectedEOF"]);

export function failureOf(error: unknown): StoreFailure {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
  if (typeof code !== "string") return "other";
  if (AUTH_CODES.has(code)) return "auth";
  if (code === "NoSuchBucket") return "no_bucket";
  if (code === "NoSuchKey") return "not_found";
  if (NETWORK_CODES.has(code)) return "network";
  return "other";
}

// 목록 쪽 수의 상한. 하루 하나씩 14일치면 한 쪽(1000키)으로 끝난다. 넘으면 다른 것이 쌓인 버킷이라 지우기를 멈춘다.
const LIST_PAGE_LIMIT = 50;

export function createR2Store(config: R2Config): ObjectStore {
  const client = new Bun.S3Client({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    endpoint: config.endpoint,
    bucket: config.bucket,
    // R2의 SigV4 지역 이름.
    region: "auto",
  });
  const attempt = async <T>(run: () => Promise<T>): Promise<StoreResult<T>> => {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      return { ok: false, failure: failureOf(error) };
    }
  };
  return {
    put: (key, data) =>
      attempt(async () => {
        await client.write(key, data, { type: "application/octet-stream" });
        return null;
      }),
    digest: (key, limit) =>
      attempt(async () => {
        const hasher = new Bun.CryptoHasher("sha256");
        let bytes = 0;
        for await (const chunk of client.file(key).stream()) {
          bytes += chunk.length;
          if (bytes > limit) return { bytes: limit + 1, sha256: "" };
          hasher.update(chunk);
        }
        return { bytes, sha256: hasher.digest("hex") };
      }),
    list: async (prefix) => {
      const keys: string[] = [];
      let token: string | undefined;
      for (let page = 0; page < LIST_PAGE_LIMIT; page += 1) {
        const listed = await attempt(() => client.list(token === undefined ? { prefix } : { prefix, continuationToken: token }));
        if (!listed.ok) return listed;
        for (const entry of listed.value.contents ?? []) if (typeof entry.key === "string") keys.push(entry.key);
        if (listed.value.isTruncated !== true) return { ok: true, value: keys };
        token = listed.value.nextContinuationToken;
        if (typeof token !== "string" || token === "") return { ok: false, failure: "other" };
      }
      return { ok: false, failure: "other" };
    },
    remove: (key) =>
      attempt(async () => {
        await client.delete(key);
        return null;
      }),
  };
}
