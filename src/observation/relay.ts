// 관측 중계: 진단 작업자의 조회 도구가 부르는 HTTP 서버. 클러스터를 읽는 토큰은 이 프로세스만 쥔다.
// 로그·지표 길 넷은 signals-request.ts가 대조하고 signals-answer.ts가 답을 만든다. 나머지는 모두 Kubernetes 조회다. 자리와 기한, 마지막 비밀 확인, 기록은 둘이 함께 쓴다.
// 한 요청의 차례는 요청 대조(request.ts) → 자리 기다림 → API 서버(upstream.ts) → 응답의 종류·대상 대조 → 요약할 목록이면 요약이 읽는 칸만 남기기(list-brief.ts) → 가림(redact.ts) → 줄인 모드면 아는 칸만 남기기(facts.ts) → 크기 상한 → 남은 비밀 확인이다.
// 앞 단계가 떨어지면 뒤 단계는 돌지 않는다: 거절한 요청은 API 서버에 닿지 않고, 확인하지 못한 응답은 본문 없이 막힌다. 답의 꼴과 코드는 observation.md가 설명한다.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { onlyRead } from "../diagnosis/list-brief.ts";
import { residue, scanText } from "../secret-scan/scan.ts";
import { createFactsView, type Withheld } from "./facts.ts";
import { redact, type Redaction } from "./redact.ts";
import { PAGE_ITEMS, parseRequest, type Place, type Query, type ReadRequest, type Refusal, type Target, upstreamPath } from "./request.ts";
import { apiVersionOf } from "./resources.ts";
import { buildSignalAnswer, encode, type SignalFailure, type SignalSuccess } from "./signals-answer.ts";
import { parseSignalRequest, type SignalRequest } from "./signals-request.ts";
import { createUpstream, getSignals, type UpstreamFailure } from "./upstream.ts";

export const READY_PATH = "/readyz";
export const PAGE_MAX_BYTES = 256 * 1024;
export const MAX_PAGES = 5;
const UPSTREAM_WAIT_MS = 5_000;
const TOTAL_WAIT_MS = 7_000;
// kubelet이 준비 확인을 기다리는 시간의 기본값.
const READY_WAIT_MS = 1_000;
// API 서버의 continue 값은 etcd 정리 주기(기본 5분)가 지나면 쓸 수 없다.
const CURSOR_TTL_MS = 5 * 60_000;
const MAX_CURSORS = 256;

export type Failure =
  | { readonly code: "forbidden"; readonly reason: Refusal }
  // 앞 요청이 자리를 쥐고 있어 기한 안에 보내지 못했다. API 서버에는 묻지 않았다.
  | { readonly code: "busy" }
  | { readonly code: "too_large"; readonly reason: "object_bytes" }
  | { readonly code: "blocked"; readonly reason: "unexpected_kind" | "unexpected_object" | "inconsistent_list" | "redaction_failed" | "secret_remains" }
  | SignalFailure
  | UpstreamFailure;

const STATUS: Readonly<Record<Failure["code"], number>> = {
  forbidden: 403,
  not_found: 404,
  cursor_expired: 410,
  too_large: 413,
  upstream_rejected: 422,
  blocked: 500,
  upstream_failed: 502,
  upstream_forbidden: 502,
  busy: 503,
  relay_not_ready: 503,
  upstream_timeout: 504,
};

// 잘린 까닭. page_bytes는 limit을 shown으로 줄여 같은 쪽을 다시 물으면 온전히 받고, page_count는 조건을 좁혀야 한다.
export type Truncation = { readonly reason: "page_bytes" | "page_items" | "page_count"; readonly shown: number; readonly received: number };

export interface Success {
  readonly ok: true;
  readonly source: { readonly kind: "kubernetes"; readonly apiVersion: string; readonly resource: string; readonly namespace: string | null; readonly name: string | null };
  readonly observedAt: string;
  // 이 답 뒤에 남은 것이 없고 잘리지도 않았다. false면 못 본 것이 있다.
  readonly complete: boolean;
  readonly truncated: Truncation | null;
  readonly continue: string | null;
  readonly masked: { readonly fields: number; readonly findings: Redaction["findings"] };
  // 줄인 모드의 답에만 있고, 보여 주지 않은 것이 0이어도 있다. 부르는 쪽은 이 칸으로 모드를 안다.
  readonly withheld?: Withheld;
  readonly object: unknown;
}

type SignalAnswer = SignalSuccess & Pick<Success, "withheld">;

export interface AuditLine {
  readonly event: "observation";
  readonly at: string;
  readonly verb: "get" | "list" | null;
  readonly resource: string | null;
  readonly namespace: string | null;
  readonly status: number;
  readonly code: Failure["code"] | "ok" | "client_closed";
  readonly reason: string | null;
  readonly bytes: number;
  readonly ms: number;
}

export interface RelaySettings {
  readonly port: number;
  // 받아들이는 Host 머리 하나("주소:포트"). 다른 이름으로 온 요청은 거절한다.
  readonly authority: string;
  readonly apiUrl: string;
  readonly tokenFile: string;
  readonly caFile: string;
  // 로그·지표를 읽는 vmauth의 origin. 없으면 그 길 넷은 not_configured로 닫힌다.
  readonly logsMetricsUrl?: string;
  // 있을 때만 앱과 사람이 쓴 글을 낸다. 빠뜨리면 줄인 모드다.
  readonly freeText?: true;
}

export interface RelayDeps {
  readonly readText: (path: string) => Promise<string>;
  readonly audit: (line: AuditLine) => void;
  readonly now?: () => number;
  readonly upstreamWaitMs?: number;
  readonly totalWaitMs?: number;
  // 시험이 가림의 빈틈을 흉내 내 마지막 확인만으로 막히는지 볼 때 바꾼다.
  readonly redact?: typeof redact;
}

export interface Relay {
  readonly port: number;
  close(): Promise<void>;
}

interface Cursor {
  readonly key: string;
  readonly query: Query;
  readonly continueToken: string;
  // 이 커서로 읽을 쪽의 번호.
  readonly page: number;
  readonly expiresAt: number;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
// 답의 꼴도 열쇠에 든다. 앞쪽과 다른 꼴로 이어 읽으면 덜어 낸 칸이 없는 칸으로 읽힌다.
const keyOf = ({ target: { resource, namespace }, brief }: ReadRequest) => `${apiVersionOf(resource)}/${resource.resource}/${namespace ?? ""}${brief === null ? "" : "?brief"}`;

export async function startRelay(settings: RelaySettings, deps: RelayDeps): Promise<Relay> {
  const now = deps.now ?? Date.now;
  const upstreamWaitMs = deps.upstreamWaitMs ?? UPSTREAM_WAIT_MS;
  const totalWaitMs = deps.totalWaitMs ?? TOTAL_WAIT_MS;
  const mask = deps.redact ?? redact;
  const freeText = settings.freeText === true;
  const upstream = createUpstream({ ...settings, readText: deps.readText });
  const slot = createSlot();
  // 커서는 API 서버의 continue 값을 밖에 내지 않으려고 메모리에 둔다. 중계가 다시 뜨면 사라지고, 부른 쪽은 cursor_expired를 받아 첫 쪽부터 다시 묻는다.
  const cursors = new Map<string, Cursor>();

  const issueCursor = (cursor: Cursor): string => {
    for (const [id, { expiresAt }] of cursors) if (expiresAt <= now() || cursors.size >= MAX_CURSORS) cursors.delete(id);
    const id = randomUUID();
    cursors.set(id, cursor);
    return id;
  };

  // 자리를 기다린 시간도 전체 기한에 든다. 자리를 얻지 못하면 묻지 않고 null이다.
  const inTurn = async <T>(signal: AbortSignal, ask: (until: AbortSignal) => Promise<T>): Promise<T | null> => {
    const deadline = performance.now() + totalWaitMs;
    const release = await slot(totalWaitMs, signal);
    if (release === null) return null;
    try {
      const wait = AbortSignal.timeout(Math.max(1, Math.min(upstreamWaitMs, Math.ceil(deadline - performance.now()))));
      return await ask(AbortSignal.any([wait, signal]));
    } finally {
      release();
    }
  };

  const readSignals = async (request: SignalRequest, origin: string, signal: AbortSignal): Promise<SignalAnswer | Failure> => {
    const answer = await inTurn(signal, (until) => getSignals(origin, request.upstreamPath, until));
    if (answer === null) return { code: "busy" };
    if (!answer.ok) return answer.failure;
    const facts = freeText ? null : createFactsView(mask, request.source.kind);
    const built = buildSignalAnswer(facts?.mask ?? mask, request, answer.body);
    if ("code" in built) return built;
    const withheld = facts?.withheldIn((built.untrusted.items as readonly Json[]).map(({ labels, fields }) => labels ?? fields));
    return { ok: true, source: request.source, observedAt: new Date(now()).toISOString(), window: request.window, ...(withheld === undefined ? {} : { withheld }), ...built };
  };

  const read = async (request: ReadRequest, signal: AbortSignal): Promise<Success | Failure> => {
    const { target, brief } = request;
    const cursor = request.cursor === null ? null : cursors.get(request.cursor);
    if (cursor !== null && (cursor === undefined || cursor.key !== keyOf(request) || cursor.expiresAt <= now())) return { code: "cursor_expired" };
    const query = cursor?.query ?? request.query;
    const answer = await inTurn(signal, (until) => upstream.get(upstreamPath(target, query, { limit: request.limit, continueToken: cursor?.continueToken ?? null }), until));
    if (answer === null) return { code: "busy" };
    if (!answer.ok) return answer.failure;
    const mismatch = shapeProblem(target, answer.body);
    if (mismatch !== null) return { code: "blocked", reason: mismatch };
    const page = cursor?.page ?? 1;
    const facts = freeText ? null : createFactsView(mask, "kubernetes");
    const view = facts?.mask ?? mask;
    const built = target.name === null ? buildList(brief === null ? view : (item, kind) => view(onlyRead(brief, item), kind, item), answer.body as Json, target, request.limit, page) : buildObject(view, answer.body, target);
    if ("code" in built) return built;
    const { continueToken, ...parts } = built;
    // API 서버는 resourceVersion을 continue와 함께 받지 않는다. 둘째 쪽부터의 판은 continue 값이 정한다.
    const { resourceVersion: _version, resourceVersionMatch: _match, ...conditions } = query;
    const next = continueToken === null ? null : issueCursor({ key: keyOf(request), query: conditions, continueToken, page: page + 1, expiresAt: now() + CURSOR_TTL_MS });
    return {
      ok: true,
      source: { kind: "kubernetes", apiVersion: apiVersionOf(target.resource), resource: target.resource.resource, namespace: maskedName(target.namespace), name: maskedName(target.name) },
      observedAt: new Date(now()).toISOString(),
      complete: next === null && parts.truncated === null,
      truncated: parts.truncated,
      continue: next,
      masked: parts.masked,
      ...(facts === null ? {} : { withheld: facts.withheldIn(target.name === null ? (parts.object as { items: unknown[] }).items : [parts.object]) }),
      object: parts.object,
    };
  };

  const answerRequest = async (req: IncomingMessage, reply: (status: number, body: string) => boolean, signal: AbortSignal): Promise<void> => {
    const started = performance.now();
    const raw = { method: req.method ?? "", target: req.url ?? "", rawHeaders: req.rawHeaders };
    const origin = settings.logsMetricsUrl;
    const signals = parseSignalRequest(raw, settings.authority, origin !== undefined, freeText, now());
    const parsed = signals ?? parseRequest(raw, settings.authority);
    let place: Place;
    let verb: AuditLine["verb"] = null;
    let result: Success | SignalAnswer | Failure;
    if (parsed.ok) {
      const { request } = parsed;
      const isSignals = "upstreamPath" in request;
      place = isSignals ? { resource: `${request.source.kind}/${request.source.view}`, namespace: null } : { resource: request.target.resource.resource, namespace: request.target.namespace };
      verb = isSignals || request.target.name !== null ? "get" : "list";
      try {
        result = isSignals ? await readSignals(request, origin!, signal) : await read(request, signal);
      } catch {
        // 뜻밖의 예외도 본문 없이 막는다. 예외 글에는 객체의 값이 들 수 있어 남기지 않는다.
        result = { code: "blocked", reason: "redaction_failed" };
      }
    } else {
      place = parsed.place;
      result = { code: "forbidden", reason: parsed.reason };
    }
    let body = "";
    if ("ok" in result) {
      body = JSON.stringify(result);
      // 칸마다의 가림이 빠뜨린 것을 다른 길로 한 번 더 본다. 남았으면 어느 칸인지 알 수 없으므로 통째로 막는다.
      // 로그·지표의 항목은 signals-answer.ts가 자른 뒤에 하나씩 확인했다. 여기서 이어진 글로 또 보면 두 줄에 걸친 글이 비밀 꼴로 읽혀, 로그를 쓰는 쪽이 조회를 끌 수 있다.
      const unchecked = "untrusted" in result ? JSON.stringify({ ...result, untrusted: undefined }) : body;
      if (residue(unchecked).length > 0) result = { code: "blocked", reason: "secret_remains" };
      else if ("untrusted" in result) body = encode(result);
    }
    const failure = "ok" in result ? null : result;
    if (failure !== null) body = JSON.stringify({ ok: false, error: failure });
    const status = failure === null ? 200 : STATUS[failure.code];
    const sent = reply(status, body);
    deps.audit({
      event: "observation",
      at: new Date(now()).toISOString(),
      verb,
      ...place,
      status,
      code: sent ? (failure?.code ?? "ok") : "client_closed",
      reason: failure !== null && "reason" in failure ? failure.reason : null,
      bytes: sent ? Buffer.byteLength(body) : 0,
      ms: Math.round(performance.now() - started),
    });
  };

  // 8KiB 질의를 인코딩하면 24KiB까지 는다. 머리 상한에 걸리면 거절 까닭 없이 431로 끝난다.
  const server = createServer({ maxHeaderSize: 32 * 1024 }, (req: IncomingMessage, res: ServerResponse) => {
    // kubelet은 파드 주소를 Host로 부른다. 이 답에는 준비 여부뿐이라 Host를 보지 않는다.
    if (req.method === "GET" && req.url === READY_PATH) {
      void upstream.ready(AbortSignal.timeout(Math.min(READY_WAIT_MS, upstreamWaitMs))).then((ready) => res.writeHead(ready ? 200 : 503, { "content-type": "text/plain" }).end(ready ? "ok" : "not ready"));
      return;
    }
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    void answerRequest(
      req,
      (status, body) => {
        if (gone.signal.aborted) return false;
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
        return true;
      },
      gone.signal,
    );
  });
  // 업그레이드와 CONNECT는 요청 처리기로 오지 않는다. 처리기가 없으면 연결만 끊겨 거절과 장애를 가를 수 없다.
  const refuseSocket = (req: IncomingMessage, socket: Duplex) => {
    socket.on("error", () => {});
    void answerRequest(
      req,
      (status, body) => {
        socket.end(`HTTP/1.1 ${status} Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
        return true;
      },
      AbortSignal.abort(),
    );
  };
  server.on("upgrade", refuseSocket);
  server.on("connect", refuseSocket);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, "0.0.0.0", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// 노드 이름처럼 이름이 주소나 자격의 꼴인 객체가 있다. 객체 안의 이름과 같은 규칙으로 가린다.
function maskedName(name: string | null): string | null {
  if (name === null) return null;
  const result = scanText(name);
  return result.verdict === "blocked" ? "[masked:blocked]" : result.text;
}

// 물은 것과 다른 종류나 대상이 오면 가림 규칙이 맞는지 알 수 없다(Table은 칸 이름이 없어 자리로 가릴 수 없다).
function shapeProblem({ resource, namespace, name }: Target, body: unknown): "unexpected_kind" | "unexpected_object" | null {
  if (!isObject(body) || body.apiVersion !== apiVersionOf(resource)) return "unexpected_kind";
  const belongs = (item: unknown, wanted: string | null): boolean => {
    if (!isObject(item) || !isObject(item.metadata) || typeof item.metadata.name !== "string") return false;
    if (wanted !== null && item.metadata.name !== wanted) return false;
    return !resource.namespaced || (typeof item.metadata.namespace === "string" && (namespace === null || item.metadata.namespace === namespace));
  };
  if (name !== null) return body.kind !== resource.kind ? "unexpected_kind" : belongs(body, name) ? null : "unexpected_object";
  if (body.kind !== `${resource.kind}List` || !Array.isArray(body.items)) return "unexpected_kind";
  for (const item of body.items) {
    if (!belongs(item, null)) return "unexpected_object";
    // 내장 리소스의 목록은 항목에 kind를 적지 않는다.
    if (item.kind !== undefined && item.kind !== resource.kind) return "unexpected_kind";
  }
  return null;
}

interface Built {
  readonly object: unknown;
  readonly truncated: Truncation | null;
  readonly continueToken: string | null;
  readonly masked: Success["masked"];
}

function buildObject(mask: typeof redact, body: unknown, { resource }: Target): Built | Failure {
  const { value, fields, findings } = mask(body, resource.kind);
  if (bytesOf(value) > PAGE_MAX_BYTES) return { code: "too_large", reason: "object_bytes" };
  return { object: value, truncated: null, continueToken: null, masked: { fields, findings } };
}

// 남은 객체가 있다면서 이어 읽을 값이 없거나 그 값의 형이 다르면 끝까지 읽었는지 알 수 없다. 온전한 목록으로 답하지 않는다.
function isConsistent({ continue: token, remainingItemCount: remaining }: Json): boolean {
  if (token !== undefined && typeof token !== "string") return false;
  if (remaining === undefined || remaining === null) return true;
  return Number.isSafeInteger(remaining) && (remaining as number) >= 0 && (remaining === 0 || (token ?? "") !== "");
}

function buildList(mask: typeof redact, body: Json, { resource }: Target, limit: number, page: number): Built | Failure {
  const received = body.items as readonly unknown[];
  const metadata = body.metadata;
  if (!isObject(metadata) || !isConsistent(metadata)) return { code: "blocked", reason: "inconsistent_list" };
  const items: unknown[] = [];
  const findings: Record<string, number> = {};
  let fields = 0;
  let size = 0;
  let cut: Truncation["reason"] | null = null;
  for (const item of received) {
    // resourceVersion=0처럼 API 서버가 limit을 지키지 않는 조회가 있다.
    if (items.length === limit) {
      cut = "page_items";
      break;
    }
    const redacted = mask(item, resource.kind);
    size += bytesOf(redacted.value) + 1;
    if (size > PAGE_MAX_BYTES) {
      cut = "page_bytes";
      break;
    }
    items.push(redacted.value);
    fields += redacted.fields;
    for (const [kind, count] of Object.entries(redacted.findings)) findings[kind] = (findings[kind] ?? 0) + count;
  }
  // 첫 객체부터 상한을 넘으면 빈 목록이 된다. "없다"로 읽히지 않게 실패로 답한다.
  if (cut === "page_bytes" && items.length === 0) return { code: "too_large", reason: "object_bytes" };
  const continueToken = typeof metadata.continue === "string" && metadata.continue !== "" ? metadata.continue : null;
  if (cut === null && continueToken !== null && page >= MAX_PAGES) cut = "page_count";
  const { resourceVersion, remainingItemCount } = metadata;
  return {
    object: {
      apiVersion: body.apiVersion,
      kind: body.kind,
      metadata: { ...(typeof resourceVersion === "string" && /^[0-9]{1,20}$/.test(resourceVersion) ? { resourceVersion } : {}), ...(typeof remainingItemCount === "number" ? { remainingItemCount } : {}) },
      items,
    },
    truncated: cut === null ? null : { reason: cut, shown: items.length, received: received.length },
    // API 서버의 커서는 받은 쪽의 끝을 가리킨다. 잘라 낸 쪽에서 이어 읽으면 못 본 객체를 건너뛴다.
    continueToken: cut === null ? continueToken : null,
    masked: { fields, findings },
  };
}

type Slot = (waitMs: number, signal: AbortSignal) => Promise<(() => void) | null>;

// upstream이 둘이어도 자리는 하나라 한 번에 하나만 묻는다. 기다리던 요청은 온 차례로 자리를 받고, 기한이 지나거나 부른 쪽이 끊으면 줄에서 빠진다.
function createSlot(): Slot {
  let held = false;
  const waiting = new Set<() => void>();
  const release = () => {
    held = false;
    const next = waiting.values().next().value;
    next?.();
  };
  return (waitMs, signal) =>
    new Promise((resolve) => {
      const take = () => {
        leave();
        held = true;
        resolve(release);
      };
      const give = () => {
        leave();
        resolve(null);
      };
      const timer = setTimeout(give, waitMs);
      const leave = () => {
        clearTimeout(timer);
        waiting.delete(take);
        signal.removeEventListener("abort", give);
      };
      if (signal.aborted) give();
      else if (!held) take();
      else {
        waiting.add(take);
        signal.addEventListener("abort", give);
      }
    });
}
