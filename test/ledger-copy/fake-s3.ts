// 시험용 가짜 S3 수신점(루프백 HTTP). 실제 R2에 닿지 않고 Bun.S3Client의 실제 요청을 받는다.
// 받는 것: 경로 꼴(path-style) PutObject·GetObject·DeleteObject·ListObjectsV2. 모든 요청의 SigV4 서명을 다시 계산해 대조하고,
// 맞지 않으면 403 SignatureDoesNotMatch, 모르는 키 ID면 403 InvalidAccessKeyId다. multipart(질의가 붙은 PUT·POST)는 501로 거절하고 기록한다.
// fault로 요청 하나를 바꿀 수 있다: 오류 응답, 연결 끊기(본문 일부를 받은 뒤), 저장 바이트 바꾸기.
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenRequest {
  readonly method: string;
  // 받은 그대로의 경로(퍼센트 인코딩 포함).
  readonly path: string;
  readonly key: string | null;
  readonly query: string;
  readonly signed: boolean;
}

export type Fault = { readonly kind: "error"; readonly status: number; readonly code: string } | { readonly kind: "drop" } | { readonly kind: "corrupt" };

export interface FakeS3 {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly objects: Map<string, Uint8Array>;
  readonly requests: SeenRequest[];
  // 요청마다 불린다. 값을 돌려주면 그 요청에 그 고장을 낸다(서명 대조 뒤).
  fault: (request: SeenRequest) => Fault | undefined;
  pageSize: number;
  close(): Promise<void>;
}

const REGION = "auto";

function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const sha256Hex = (data: string) => createHash("sha256").update(data).digest("hex");

// SigV4(https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html)를 받는 쪽에서 다시 계산한다.
function signatureProblem(req: IncomingMessage, url: URL, accessKeyId: string, secretAccessKey: string): "InvalidAccessKeyId" | "SignatureDoesNotMatch" | null {
  const auth = req.headers.authorization ?? "";
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/.exec(auth);
  if (match === null) return "SignatureDoesNotMatch";
  const [, keyId, day, region, signedHeaders, signature] = match;
  if (keyId !== accessKeyId) return "InvalidAccessKeyId";
  const amzDate = String(req.headers["x-amz-date"] ?? "");
  if (region !== REGION || !amzDate.startsWith(day!)) return "SignatureDoesNotMatch";
  const names = signedHeaders!.split(";");
  if (!names.includes("host") || !names.includes("x-amz-date") || !names.includes("x-amz-content-sha256")) return "SignatureDoesNotMatch";
  const query = [...url.searchParams].map(([k, v]) => [uriEncode(k), uriEncode(v)] as const).sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1));
  const canonical = [
    req.method!,
    url.pathname,
    query.map(([k, v]) => `${k}=${v}`).join("&"),
    names.map((name) => `${name}:${String(req.headers[name] ?? "").trim()}\n`).join(""),
    signedHeaders!,
    String(req.headers["x-amz-content-sha256"] ?? ""),
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day!), region!), "s3"), "aws4_request");
  return createHmac("sha256", key).update(toSign).digest("hex") === signature ? null : "SignatureDoesNotMatch";
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function errorReply(res: ServerResponse, status: number, code: string): void {
  res.writeHead(status, { "content-type": "application/xml" });
  res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>fake</Message></Error>`);
}

export async function startFakeS3(options: { readonly bucket?: string } = {}): Promise<FakeS3> {
  const bucket = options.bucket ?? "olive-ledger-test";
  const objects = new Map<string, Uint8Array>();
  const requests: SeenRequest[] = [];
  const fake = {
    bucket,
    accessKeyId: `AKFAKE${crypto.randomUUID().replace(/-/g, "").slice(0, 14).toUpperCase()}`,
    secretAccessKey: `fake-secret-${crypto.randomUUID()}`,
    objects,
    requests,
    fault: (() => undefined) as FakeS3["fault"],
    pageSize: 1_000,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const problem = signatureProblem(req, url, fake.accessKeyId, fake.secretAccessKey);
    const prefix = `/${bucket}/`;
    const rootPath = url.pathname === `/${bucket}` || url.pathname === prefix;
    const key = !rootPath && url.pathname.startsWith(prefix) ? decodeURIComponent(url.pathname.slice(prefix.length)) : null;
    const seen: SeenRequest = { method: req.method!, path: url.pathname, key, query: url.search, signed: problem === null };
    requests.push(seen);
    const fault = problem === null ? fake.fault(seen) : undefined;
    const chunks: Buffer[] = [];
    let dropped = false;
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      // 본문 일부를 받은 뒤 끊는다(올리기 중 끊김).
      if (fault?.kind === "drop" && !dropped) {
        dropped = true;
        req.socket.destroy();
      }
    });
    req.on("end", () => {
      if (dropped) return;
      if (fault?.kind === "drop") return void req.socket.destroy();
      if (problem !== null) return errorReply(res, 403, problem);
      if (!rootPath && key === null) return errorReply(res, 404, "NoSuchBucket");
      if (fault?.kind === "error") return errorReply(res, fault.status, fault.code);
      const body = new Uint8Array(Buffer.concat(chunks));
      if (req.method === "PUT" && key !== null && url.search === "") {
        const stored = fault?.kind === "corrupt" && body.length > 0 ? body.map((byte, i) => (i === 0 ? byte ^ 0xff : byte)) : body;
        objects.set(key, stored);
        res.writeHead(200, { etag: `"${createHash("md5").update(stored).digest("hex")}"` });
        return void res.end();
      }
      if (req.method === "GET" && key !== null && url.search === "") {
        const object = objects.get(key);
        if (object === undefined) return errorReply(res, 404, "NoSuchKey");
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(object.length) });
        return void res.end(Buffer.from(object));
      }
      if (req.method === "DELETE" && key !== null && url.search === "") {
        objects.delete(key);
        res.writeHead(204);
        return void res.end();
      }
      if (req.method === "GET" && rootPath && url.searchParams.get("list-type") === "2") {
        const wanted = url.searchParams.get("prefix") ?? "";
        const all = [...objects.keys()].filter((k) => k.startsWith(wanted)).sort();
        const start = Number(url.searchParams.get("continuation-token") ?? "0");
        const page = all.slice(start, start + fake.pageSize);
        const more = start + page.length < all.length;
        const contents = page.map((k) => `<Contents><Key>${xml(k)}</Key><Size>${objects.get(k)!.length}</Size><LastModified>2026-12-17T00:00:00.000Z</LastModified><ETag>"e"</ETag></Contents>`).join("");
        res.writeHead(200, { "content-type": "application/xml" });
        return void res.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xml(wanted)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${fake.pageSize}</MaxKeys><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + page.length}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`,
        );
      }
      return errorReply(res, 501, "NotImplemented");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return Object.assign(fake, {
    endpoint: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}
