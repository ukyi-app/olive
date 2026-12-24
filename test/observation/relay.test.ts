import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { connect } from "node:net";
import { type AuditLine, MAX_PAGES, PAGE_MAX_BYTES, type Relay, startRelay, type Success } from "../../src/observation/relay.ts";
import { makePki } from "../transport/certs.ts";
import { redact } from "../../src/observation/redact.ts";
import { type FakeApi, json, type SeenRequest, send, startFakeApi } from "./fake-api.ts";
import * as plants from "../secret-scan/plants.ts";

const AUTHORITY = "relay.test:8080";
const TOKEN = `fake-sa-token-${"x".repeat(20)}`;
const TOKEN_FILE = "/token";
const CA_FILE = "/ca.crt";

let api: FakeApi;
let relay: Relay;
let files: Record<string, string>;
let audit: AuditLine[];
let clock = Date.parse("2026-01-02T03:04:05Z");

const readText = async (path: string) => {
  const text = files[path];
  if (text === undefined) throw new Error("없다");
  return text;
};
const settings = () => ({ port: 0, authority: AUTHORITY, apiUrl: api.url, tokenFile: TOKEN_FILE, caFile: CA_FILE });

beforeAll(async () => {
  api = await startFakeApi();
  relay = await startRelay(settings(), { readText, audit: (line) => audit.push(line), now: () => clock, upstreamWaitMs: 400, totalWaitMs: 700 });
});
afterAll(async () => {
  await relay.close();
  await api.close();
});
beforeEach(() => {
  api.requests.length = 0;
  api.answer = () => json({}, { status: 500 });
  audit = [];
  files = { [TOKEN_FILE]: `${TOKEN}\n`, [CA_FILE]: api.ca };
});

const HOST = [`Host: ${AUTHORITY}`];
const get = async (target: string, headers: readonly string[] = HOST, port = relay.port) => {
  const reply = await send(port, `GET ${target} HTTP/1.1`, headers);
  return { status: reply.status, text: reply.body, body: JSON.parse(reply.body) as Success & { error?: { code: string; reason?: string } } };
};
const errorOf = async (target: string, headers?: readonly string[]): Promise<unknown[]> => {
  const { status, body } = await get(target, headers);
  return [status, body.ok, body.error?.code, body.error?.reason];
};

// 설계 문서의 허용 표를 옮겨 적은 것. 구현의 표(resources.ts)에서 만들지 않는다: 표에 줄이 늘거나 빠지면 여기서 드러나야 한다.
const NAMESPACED: readonly (readonly [string, string, string])[] = [
  ["v1", "pods", "Pod"], ["v1", "services", "Service"], ["v1", "events", "Event"], ["v1", "persistentvolumeclaims", "PersistentVolumeClaim"],
  ["apps/v1", "deployments", "Deployment"], ["apps/v1", "replicasets", "ReplicaSet"], ["apps/v1", "statefulsets", "StatefulSet"], ["apps/v1", "daemonsets", "DaemonSet"],
  ["batch/v1", "jobs", "Job"], ["batch/v1", "cronjobs", "CronJob"],
  ["networking.k8s.io/v1", "ingresses", "Ingress"], ["events.k8s.io/v1", "events", "Event"],
  ["postgresql.cnpg.io/v1", "clusters", "Cluster"], ["postgresql.cnpg.io/v1", "databases", "Database"], ["postgresql.cnpg.io/v1", "backups", "Backup"], ["postgresql.cnpg.io/v1", "scheduledbackups", "ScheduledBackup"],
  ["external-secrets.io/v1", "externalsecrets", "ExternalSecret"], ["argoproj.io/v1alpha1", "applications", "Application"],
  ["cert-manager.io/v1", "certificates", "Certificate"], ["cert-manager.io/v1", "certificaterequests", "CertificateRequest"], ["cert-manager.io/v1", "issuers", "Issuer"],
  ["acme.cert-manager.io/v1", "orders", "Order"], ["acme.cert-manager.io/v1", "challenges", "Challenge"],
];
const CLUSTER: readonly (readonly [string, string, string])[] = [
  ["v1", "nodes", "Node"], ["v1", "namespaces", "Namespace"], ["v1", "persistentvolumes", "PersistentVolume"], ["cert-manager.io/v1", "clusterissuers", "ClusterIssuer"],
];
const rootOf = (apiVersion: string) => (apiVersion.includes("/") ? `/apis/${apiVersion}` : `/api/${apiVersion}`);
const listOf = (apiVersion: string, kind: string, items: readonly object[], metadata: object = {}) => ({ apiVersion, kind: `${kind}List`, metadata: { resourceVersion: "7", ...metadata }, items });
const pod = (name: string, extra: object = {}) => ({ metadata: { name, namespace: "web" }, ...extra });
const pods = (count: number, metadata: object = {}) => listOf("v1", "Pod", Array.from({ length: count }, (_, i) => pod(`p-${i}`)), metadata);

test("relay: 허용 리소스 전부를 get과 list로 읽고, API 서버에는 같은 경로로 토큰을 실어 한 번씩 묻는다", async () => {
  for (const [apiVersion, resource, kind] of [...NAMESPACED, ...CLUSTER]) {
    const scoped = !CLUSTER.some(([, known]) => known === resource);
    const metadata = { name: "web-0", ...(scoped ? { namespace: "web" } : {}) };
    api.answer = ({ path }) => json(path.endsWith("/web-0") ? { apiVersion, kind, metadata, status: { phase: "Seen" } } : listOf(apiVersion, kind, [{ metadata, status: { phase: "Seen" } }]));
    const inside = `${rootOf(apiVersion)}${scoped ? "/namespaces/web" : ""}/${resource}`;
    const targets = scoped ? [`${inside}/web-0`, inside, `${rootOf(apiVersion)}/${resource}`] : [`${inside}/web-0`, inside];
    for (const target of targets) {
      api.requests.length = 0;
      const { status, body } = await get(target);
      expect([target, status, body.ok, body.complete]).toEqual([target, 200, true, true]);
      expect([target, JSON.stringify(body.object).includes('"phase":"Seen"')]).toEqual([target, true]);
      expect(api.requests.map(({ method, path }) => [method, path])).toEqual([["GET", target]]);
      expect(api.requests[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(api.requests[0]!.headers.get("accept")).toBe("application/json");
    }
  }
}, 30_000);

test("relay: 목록 밖 리소스·하위 리소스·그룹은 403이고 API 서버에 묻지 않는다", async () => {
  api.answer = () => json(pods(1));
  const denied = [
    "/api/v1/secrets", "/api/v1/namespaces/web/secrets", "/api/v1/namespaces/web/secrets/web-env", "/api/v1/namespaces/web/configmaps", "/api/v1/configmaps",
    ...["log", "exec", "attach", "portforward", "proxy", "status", "ephemeralcontainers", "eviction", "binding"].map((sub) => `/api/v1/namespaces/web/pods/web-0/${sub}`),
    "/api/v1/namespaces/web/services/web/proxy", "/api/v1/namespaces/web/services/web/proxy/admin", "/api/v1/nodes/node-1/proxy", "/api/v1/nodes/node-1/proxy/logs", "/api/v1/nodes/node-1/status",
    "/api/v1/namespaces/web/status", "/api/v1/namespaces/web/finalize", "/api/v1/namespaces/web/serviceaccounts/default/token", "/api/v1/namespaces/web/serviceaccounts",
    "/apis/apps/v1/namespaces/web/deployments/web/scale", "/apis/apps/v1/namespaces/web/deployments/web/status",
    "/api/v1/watch/pods", "/api/v1/watch/namespaces/web/pods", "/api/v1/proxy/nodes/node-1", "/api/v1/endpoints", "/api/v1/replicationcontrollers", "/api/v1/componentstatuses",
    "/apis/discovery.k8s.io/v1/endpointslices", "/apis/networking.k8s.io/v1/networkpolicies", "/apis/argoproj.io/v1alpha1/applicationsets", "/apis/argoproj.io/v1alpha1/appprojects",
    "/apis/barmancloud.cnpg.io/v1/objectstores", "/apis/external-secrets.io/v1/clustersecretstores", "/apis/external-secrets.io/v1/secretstores",
    "/apis/rbac.authorization.k8s.io/v1/clusterroles", "/apis/authentication.k8s.io/v1/tokenreviews", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", "/apis/metrics.k8s.io/v1beta1/pods",
    "/apis/apps/v1beta1/deployments", "/apis/apps/v1/pods", "/api/v2/pods", "/apis/v1/pods", "/api/apps/v1/deployments",
    // 네임스페이스에 속한 것을 네임스페이스 없이 이름으로, 클러스터 범위를 네임스페이스 안에서.
    "/api/v1/pods/web-0", "/api/v1/namespaces/web/nodes", "/api/v1/namespaces/web/nodes/node-1",
    "/", "/api", "/apis", "/api/v1", "/apis/apps/v1", "/version", "/openapi/v2", "/openapi/v3", "/metrics", "/healthz", "/livez", "/logs", "/logs/query", "/metrics/query", "/swagger.json",
  ];
  for (const target of denied) {
    const [status, ok, code] = await errorOf(target);
    expect([target, status, ok, code]).toEqual([target, 403, false, "forbidden"]);
  }
  expect(api.requests).toEqual([]);
  expect(audit).toHaveLength(denied.length);
});

test("relay: GET 밖의 메서드, watch, 업그레이드, 본문이 붙은 요청은 403이고 API 서버에 묻지 않는다", async () => {
  api.answer = () => json(pods(1));
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE", "PROPFIND"]) {
    const { status } = await send(relay.port, `${method} /api/v1/namespaces/web/pods HTTP/1.1`, HOST);
    expect([method, status, audit.at(-1)!.reason]).toEqual([method, 403, "method_not_allowed"]);
  }
  expect((await send(relay.port, "CONNECT kubernetes.default.svc:443 HTTP/1.1", HOST)).status).toBe(403);
  const list = "/api/v1/namespaces/web/pods";
  for (const query of ["watch=true", "watch=1", "watch=false", "watch", "allowWatchBookmarks=true", "sendInitialEvents=true", "limit=5&watch=true", "%77atch=true", "Watch=true", "follow=true", "dryRun=All", "pretty=true", "as=admin"]) {
    expect([query, ...(await errorOf(`${list}?${query}`))]).toEqual([query, 403, false, "forbidden", "query_not_allowed"]);
  }
  expect(await errorOf(list, [...HOST, "Connection: Upgrade", "Upgrade: websocket"])).toEqual([403, false, "forbidden", "upgrade_not_allowed"]);
  expect(await errorOf(list, [...HOST, "Upgrade: SPDY/3.1"])).toEqual([403, false, "forbidden", "upgrade_not_allowed"]);
  const withBody = await send(relay.port, `GET ${list} HTTP/1.1`, [...HOST, "Content-Length: 2"], "{}");
  expect([withBody.status, JSON.parse(withBody.body).error.reason]).toEqual([403, "body_not_allowed"]);
  expect(api.requests).toEqual([]);
});

test("relay: 인코딩·점 경로·절대 URL·겹친 질의·다른 Host·Table 요청으로 비켜 가지 못한다", async () => {
  api.answer = () => json(pods(1));
  const list = "/api/v1/namespaces/web/pods";
  const forms = [
    "/api/v1/namespaces/web/pods/../secrets", "/api/v1/namespaces/web/pods/./web-0", "/api/v1/namespaces/web/pods/%2e%2e/secrets", "/api/v1/namespaces/web/pods/%252e%252e/secrets",
    "/api/v1/namespaces/web%2Fsecrets", "/api/v1/namespaces/web%2fpods", "/api/v1/namespaces/web/pods/web-0%2Flog", "/api/v1/namespaces/web/pods/web-0%252Flog", "/api/v1/%73ecrets", "/api/v1/%70ods",
    "//api/v1/pods", "/api//v1/pods", "/api/v1/pods/", "/api\\v1/pods", "/api/v1/pods;x=1", "/api/v1/pods#x",
    "http://relay.test:8080/api/v1/pods", "https://kubernetes.default.svc/api/v1/secrets", "//evil.example/api/v1/pods",
  ];
  for (const target of forms) expect([target, ...(await errorOf(target))]).toEqual([target, 403, false, "forbidden", "target_form"]);
  for (const target of ["/api/v1/namespaces/WEB/pods", "/api/v1/namespaces/web/pods/Web_0", "/api/v1/namespaces/-web/pods", `/api/v1/namespaces/${"a".repeat(64)}/pods`]) {
    expect([target, (await errorOf(target))[0]]).toEqual([target, 403]);
  }
  for (const query of ["limit=1&limit=2", "labelSelector=a&labelSelector=b", "limit=1&%6cimit=2"]) expect([query, (await errorOf(`${list}?${query}`))[0]]).toEqual([query, 403]);
  expect((await errorOf(`${list}?limit=1&limit=2`))[3]).toBe("query_duplicate");
  for (const query of ["limit=0", "limit=-1", "limit=NaN", "limit=101", "limit=1e2", "limit=", "limit", "labelSelector=app%253Dweb", "labelSelector=%zz", "labelSelector=a%0d%0aX:1", "labelSelector=a%26watch%3Dtrue", "timeoutSeconds=60", "continue=abc", "resourceVersionMatch=x"]) {
    expect([query, ...(await errorOf(`${list}?${query}`))]).toEqual([query, 403, false, "forbidden", "query_value"]);
  }
  expect(await errorOf(`${list}?labelSelector=${"a%20".repeat(2_800)}`)).toEqual([403, false, "forbidden", "query_too_long"]);
  expect(await errorOf(`${list}/web-0?labelSelector=a`)).toEqual([403, false, "forbidden", "query_not_allowed"]);
  for (const headers of [["Host: evil.example"], ["Host: relay.test"], [`Host: ${AUTHORITY}`, "Host: evil.example"], [`Host: ${AUTHORITY}`, `Host: ${AUTHORITY}`]]) {
    expect([headers, ...(await errorOf(list, headers))]).toEqual([headers, 403, false, "forbidden", "host_not_allowed"]);
  }
  for (const accept of ["application/json;as=Table;v=v1;g=meta.k8s.io", "application/json;as=Table;v=v1;g=meta.k8s.io,application/json", "application/vnd.kubernetes.protobuf", "application/yaml", "application/json;stream=watch", "text/html"]) {
    expect([accept, ...(await errorOf(list, [...HOST, `Accept: ${accept}`]))]).toEqual([accept, 403, false, "forbidden", "accept_not_allowed"]);
  }
  expect(api.requests).toEqual([]);
});

test("relay: 부른 쪽의 머리는 API 서버로 가지 않고, 셀렉터는 푼 값 그대로 간다", async () => {
  api.answer = () => json(pods(1));
  const { status } = await get("/api/v1/namespaces/web/pods?labelSelector=app+in+(web%2Capi)%2Ctier%21%3Ddb&fieldSelector=status.phase%3DPending&limit=7", [...HOST, "Accept: application/json", "Authorization: Bearer caller", "Impersonate-User: admin", "X-Remote-User: admin", "Cookie: a=b"]);
  expect(status).toBe(200);
  const seen = api.requests[0]!;
  expect(seen.query).toEqual({ labelSelector: "app in (web,api),tier!=db", fieldSelector: "status.phase=Pending", limit: "7" });
  expect(seen.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  for (const name of ["impersonate-user", "x-remote-user", "cookie"]) expect([name, seen.headers.get(name)]).toEqual([name, null]);
});

test("relay: 객체에 심은 비밀이 응답과 기록 어디에도 없고, 원인 찾기에 쓰는 칸은 남는다", async () => {
  const patterned = [plants.GITHUB_TOKEN, plants.MODEL_KEY, plants.TAILSCALE_KEY, plants.AWS_KEY, plants.JWT, plants.PEM_BODY, plants.DISCORD_WEBHOOK, plants.EMAIL, plants.TAILNET_HOST, plants.TAILSCALE_IP, plants.TAILSCALE_IP6, plants.RANDOM_TOKEN];
  const everywhere = [...patterned.filter((secret) => secret !== plants.PEM_BODY), plants.PRIVATE_KEY];
  const item = {
    metadata: { name: "web-0", namespace: "web", annotations: { note: plants.plain("annotation") }, labels: Object.fromEntries(everywhere.map((secret) => [secret, "x"])) },
    spec: { containers: [{ name: "web", env: [{ name: "DB_PASSWORD", value: plants.plain("env") }], command: [plants.plain("command")] }], firstSeen: everywhere.map((secret) => ({ deep: secret })) },
    status: { phase: "Pending", startTime: "2026-01-02T03:00:00Z", containerStatuses: [{ imageID: `ghcr.io/example/web@sha256:${"0a".repeat(32)}`, state: { waiting: { reason: "CrashLoopBackOff", message: `failed: ${everywhere.join(" | ")}` } } }] },
  };
  api.answer = ({ path }) => json(path.endsWith("/web-0") ? { apiVersion: "v1", kind: "Pod", ...item } : listOf("v1", "Pod", [item]));
  for (const target of ["/api/v1/namespaces/web/pods/web-0", "/api/v1/namespaces/web/pods"]) {
    const { status, text, body } = await get(target);
    expect([target, status]).toEqual([target, 200]);
    const visible = `${text}\n${JSON.stringify(audit)}`;
    for (const secret of [...patterned, "plainfake", TOKEN]) expect([target, secret, visible.includes(secret)]).toEqual([target, secret, false]);
    for (const kept of ["Pending", "CrashLoopBackOff", "2026-01-02T03:00:00Z", `sha256:${"0a".repeat(32)}`, "DB_PASSWORD", '"name":"web-0"']) expect([target, kept, text.includes(kept)]).toEqual([target, kept, true]);
    // annotation, env 값, command, 그리고 이름이 PRIVATE KEY로 끝나는 label의 값.
    expect(body.masked.fields).toBe(4);
    expect(body.masked.findings.email).toBe(3);
  }
});

test("relay: 물은 것과 다른 종류·대상이 오면 본문 없이 막는다", async () => {
  const one = "/api/v1/namespaces/web/pods/web-0";
  const list = "/api/v1/namespaces/web/pods";
  const secret = plants.plain("wrong");
  const cases: readonly (readonly [string, string, () => Response, string])[] = [
    ["Table", list, () => json({ kind: "Table", apiVersion: "meta.k8s.io/v1", rows: [{ cells: [secret] }] }), "unexpected_kind"],
    ["Status 200", list, () => json({ kind: "Status", apiVersion: "v1", message: secret }), "unexpected_kind"],
    ["Secret 목록", list, () => json({ kind: "SecretList", apiVersion: "v1", items: [pod(secret)] }), "unexpected_kind"],
    ["항목이 Secret", list, () => json(listOf("v1", "Pod", [{ kind: "Secret", ...pod(secret) }])), "unexpected_kind"],
    ["items null", list, () => json({ kind: "PodList", apiVersion: "v1", items: null }), "unexpected_kind"],
    ["items 없음", list, () => json({ kind: "PodList", apiVersion: "v1" }), "unexpected_kind"],
    ["다른 네임스페이스", list, () => json(listOf("v1", "Pod", [{ metadata: { name: secret, namespace: "other" } }])), "unexpected_object"],
    ["다른 이름", one, () => json({ kind: "Pod", apiVersion: "v1", ...pod(secret) }), "unexpected_object"],
    ["JSON 아님", one, () => new Response(`{"kind":"Pod", ${secret}`, { headers: { "content-type": "application/json" } }), "not_json"],
    ["protobuf", one, () => new Response(secret, { headers: { "content-type": "application/vnd.kubernetes.protobuf" } }), "not_json"],
    ["빈 답", list, () => new Response("", { headers: { "content-type": "application/json" } }), "not_json"],
    ["너무 깊음", one, () => new Response(`{"kind":"Pod","apiVersion":"v1","metadata":{"name":"web-0","namespace":"web"},"x":${"[".repeat(5_000)}"${secret}"${"]".repeat(5_000)}}`, { headers: { "content-type": "application/json" } }), "redaction_failed"],
  ];
  for (const [label, target, answer, reason] of cases) {
    api.answer = answer;
    const { status, text, body } = await get(target);
    expect([label, status, body.error]).toEqual([label, 500, { code: "blocked", reason }]);
    expect([label, `${text}${JSON.stringify(audit)}`.includes(secret)]).toEqual([label, false]);
  }
});

test("relay: API 서버의 실패는 까닭마다 다른 코드이고 빈 목록으로 보이지 않는다", async () => {
  const list = "/api/v1/namespaces/web/pods";
  const secret = plants.plain("status-message");
  const status = (code: number) => () => json({ kind: "Status", message: secret }, { status: code });
  const cases: readonly (readonly [string, () => Response | Promise<Response>, number, object])[] = [
    ["400", status(400), 422, { code: "upstream_rejected" }],
    ["401", status(401), 502, { code: "upstream_failed", reason: "unauthorized", status: 401 }],
    ["403", status(403), 502, { code: "upstream_forbidden" }],
    ["404", status(404), 404, { code: "not_found" }],
    ["410", status(410), 410, { code: "cursor_expired" }],
    ["500", status(500), 502, { code: "upstream_failed", reason: "status", status: 500 }],
    ["머리 전 멈춤", () => Bun.sleep(2_000).then(() => json(pods(0))), 504, { code: "upstream_timeout" }],
    ["본문 도중 멈춤", () => new Response(new ReadableStream({ async start(c) { c.enqueue(Buffer.from('{"kind":"PodList","apiVersion":"v1","items":[')); await Bun.sleep(2_000); c.close(); } }), { headers: { "content-type": "application/json" } }), 504, { code: "upstream_timeout" }],
  ];
  for (const [label, answer, expected, error] of cases) {
    api.answer = answer;
    const { status: got, text, body } = await get(list);
    expect([label, got, body as object]).toEqual([label, expected, { ok: false, error }]);
    expect([label, text.includes(secret), text.includes("items")]).toEqual([label, false, false]);
  }
});

test("relay: 리다이렉트를 따르지 않고 토큰을 다른 곳에 보내지 않는다", async () => {
  api.answer = ({ path }) => (path === "/api/v1/nodes" ? new Response(null, { status: 307, headers: { location: `${api.url}/api/v1/secrets` } }) : json(pods(1)));
  expect((await get("/api/v1/nodes")).body.error as object).toEqual({ code: "upstream_failed", reason: "redirect", status: 307 });
  expect(api.requests.map(({ path }) => path)).toEqual(["/api/v1/nodes"]);
});

test("relay: CA가 서명하지 않은 API 서버에는 토큰을 보내지 않고, 토큰과 CA는 요청마다 다시 읽는다", async () => {
  api.answer = () => json(pods(1));
  const list = "/api/v1/namespaces/web/pods";
  files[CA_FILE] = makePki().ca.pem;
  expect(await errorOf(list)).toEqual([502, false, "upstream_failed", "network"]);
  expect(api.requests).toEqual([]);
  files[CA_FILE] = api.ca;
  files[TOKEN_FILE] = "rotated-token";
  expect((await get(list)).status).toBe(200);
  expect(api.requests.at(-1)!.headers.get("authorization")).toBe("Bearer rotated-token");
  // 바뀐 CA는 이미 붙었던 상대에게도 다음 요청부터 선다.
  files[CA_FILE] = makePki().ca.pem;
  expect((await get(list)).status).toBe(502);
  files[CA_FILE] = api.ca;
  for (const broken of ["", "two words", "line\nbreak"]) {
    files[TOKEN_FILE] = broken;
    expect([broken, ...(await errorOf(list))]).toEqual([broken, 503, false, "relay_not_ready", "token_unreadable"]);
  }
  files[TOKEN_FILE] = TOKEN;
  delete files[CA_FILE];
  expect(await errorOf(list)).toEqual([503, false, "relay_not_ready", "ca_unreadable"]);
  expect(api.requests).toHaveLength(1);
});

test("relay: 준비 확인은 토큰과 CA를 읽을 수 있을 때만 200이고 기록과 API 요청을 만들지 않는다", async () => {
  const ready = () => send(relay.port, "GET /readyz HTTP/1.1", ["Host: 10.42.0.9:8080"]);
  expect(await ready()).toEqual({ status: 200, body: "ok" });
  delete files[TOKEN_FILE];
  expect((await ready()).status).toBe(503);
  expect([api.requests.length, audit.length]).toEqual([0, 0]);
});

test("relay: 다음 쪽은 중계의 커서로만 읽고, 조건을 이어받고, 다섯 쪽에서 멈춘다", async () => {
  api.answer = ({ query }) => json(pods(2, { continue: `k8s-token-${Number(query.continue?.split("-").at(-1) ?? 0) + 1}`, remainingItemCount: 9 }));
  const list = "/api/v1/namespaces/web/pods";
  let page = await get(`${list}?limit=2&labelSelector=app%3Dweb`);
  const cursors: string[] = [];
  for (let n = 2; n <= MAX_PAGES; n += 1) {
    expect([page.body.complete, page.body.truncated]).toEqual([false, null]);
    // API 서버의 커서에는 마지막 객체의 이름이 들어 있다. 답에 나오지 않는다.
    expect(page.text.includes("k8s-token")).toBe(false);
    cursors.push(page.body.continue!);
    page = await get(`${list}?limit=2&continue=${page.body.continue}`);
    expect(api.requests.at(-1)!.query).toEqual({ labelSelector: "app=web", limit: "2", continue: `k8s-token-${n - 1}` });
  }
  expect([page.status, page.body.complete, page.body.continue, page.body.truncated]).toEqual([200, false, null, { reason: "page_count", shown: 2, received: 2 }]);

  const before = api.requests.length;
  // 다른 경로, 다른 조건, 모르는 커서, 기한이 지난 커서.
  expect((await errorOf(`/api/v1/namespaces/other/pods?continue=${cursors[0]}`))[2]).toBe("cursor_expired");
  expect((await errorOf(`/api/v1/pods?continue=${cursors[0]}`))[2]).toBe("cursor_expired");
  expect((await errorOf(`${list}?continue=${cursors[0]}&labelSelector=a`))[3]).toBe("query_not_allowed");
  expect((await errorOf(`${list}?continue=00000000-0000-4000-8000-000000000000`))[2]).toBe("cursor_expired");
  clock += 6 * 60_000;
  expect((await errorOf(`${list}?continue=${cursors[0]}`))[2]).toBe("cursor_expired");
  expect(api.requests).toHaveLength(before);
});

test("relay: resourceVersion으로 시작한 목록의 둘째 쪽은 그 조건 없이 커서로만 묻는다", async () => {
  // API 서버는 resourceVersion과 continue가 함께 오면 400으로 거절한다.
  api.answer = ({ query }) => (query.continue !== undefined && (query.resourceVersion !== undefined || query.resourceVersionMatch !== undefined) ? json({}, { status: 400 }) : json(pods(1, query.continue === undefined ? { continue: "tok" } : {})));
  const list = "/api/v1/namespaces/web/pods";
  const first = await get(`${list}?resourceVersion=5&resourceVersionMatch=NotOlderThan&labelSelector=a&limit=1`);
  expect(api.requests[0]!.query).toEqual({ resourceVersion: "5", resourceVersionMatch: "NotOlderThan", labelSelector: "a", limit: "1" });
  const second = await get(`${list}?limit=1&continue=${first.body.continue}`);
  expect([second.status, second.body.complete]).toEqual([200, true]);
  expect(api.requests[1]!.query).toEqual({ labelSelector: "a", limit: "1", continue: "tok" });
});

test("relay: 목록의 metadata가 어긋나면 온전한 목록으로 답하지 않고 막는다", async () => {
  const list = "/api/v1/namespaces/web/pods";
  for (const metadata of [{ remainingItemCount: 12 }, { remainingItemCount: 12, continue: "" }, { continue: 7 }, { continue: null }, { remainingItemCount: "3", continue: "tok" }, { remainingItemCount: -1 }]) {
    api.answer = () => json(pods(0, metadata));
    expect([metadata, ...(await errorOf(list))]).toEqual([metadata, 500, false, "blocked", "inconsistent_list"]);
  }
  api.answer = () => json({ apiVersion: "v1", kind: "PodList", items: [] });
  expect(await errorOf(list)).toEqual([500, false, "blocked", "inconsistent_list"]);
  api.answer = () => json(pods(1, { remainingItemCount: 0 }));
  expect((await get(list)).body.complete).toBe(true);
});

test("relay: 이름이 가림 꼴인 객체도 읽히고, 이름은 source와 객체에서 모두 가려진다", async () => {
  api.answer = () => json({ apiVersion: "v1", kind: "Node", metadata: { name: plants.TAILSCALE_IP }, status: { phase: "Seen" } });
  const { status, text, body } = await get(`/api/v1/nodes/${plants.TAILSCALE_IP}`);
  expect([status, body.source.name, text.includes(plants.TAILSCALE_IP)]).toEqual([200, "[masked:tailscale_ip]", false]);
  expect(text.includes('"phase":"Seen"')).toBe(true);
});

test("relay: 칸마다의 가림이 놓친 비밀은 마지막 확인이 본문 없이 막는다", async () => {
  const leaky = await startRelay(settings(), { readText, audit: (line) => audit.push(line), redact: (value) => ({ value, fields: 0, findings: {} }) });
  try {
    for (const [message, status] of [[plants.EMAIL, 500], ["fatal:\ngit@github.com: denied", 200]] as const) {
      api.answer = ({ path }) => json(path.endsWith("/web-0") ? { apiVersion: "v1", kind: "Pod", ...pod("web-0", { status: { message } }) } : listOf("v1", "Pod", [pod("web-0", { status: { message } })]));
      for (const target of ["/api/v1/namespaces/web/pods/web-0", "/api/v1/namespaces/web/pods"]) {
        const reply = await get(target, HOST, leaky.port);
        expect([message, reply.status, reply.body.error]).toEqual([message, status, status === 500 ? ({ code: "blocked", reason: "secret_remains" } as never) : undefined]);
        expect(reply.text.includes(plants.EMAIL)).toBe(false);
      }
    }
  } finally {
    await leaky.close();
  }
  // 같은 글이 실제 가림을 지나면 200이다.
  expect(JSON.stringify(redact({ message: plants.EMAIL }, "Pod").value)).toBe('{"message":"[masked:email]"}');
});

test("relay: 상한을 넘으면 잘림을 알리고, 하나도 싣지 못하면 빈 목록이 아니라 실패다", async () => {
  const list = "/api/v1/namespaces/web/pods";
  const filler = "가 ".repeat(10_000);
  const big = (count: number) => listOf("v1", "Pod", Array.from({ length: count }, (_, i) => pod(`p-${i}`, { status: { message: filler } })), { continue: "next" });
  api.answer = ({ query }) => json(big(Math.min(20, Number(query.limit))));
  const cut = await get(list);
  const shown = cut.body.truncated!.shown;
  expect([cut.status, cut.body.complete, cut.body.continue, cut.body.truncated]).toEqual([200, false, null, { reason: "page_bytes", shown, received: 20 }]);
  expect(shown).toBeGreaterThan(0);
  expect((cut.body.object as { items: unknown[] }).items).toHaveLength(shown);
  expect(Buffer.byteLength(JSON.stringify(cut.body.object))).toBeLessThan(PAGE_MAX_BYTES + 1_024);
  // 알려 준 수로 다시 물으면 온전한 쪽과 커서를 받는다.
  const again = await get(`${list}?limit=${shown}`);
  expect([again.body.truncated, typeof again.body.continue]).toEqual([null, "string"]);

  api.answer = () => json(pods(9));
  expect((await get(`${list}?limit=4&resourceVersion=0`)).body.truncated).toEqual({ reason: "page_items", shown: 4, received: 9 });

  const huge = "가 ".repeat(100_000);
  api.answer = ({ path }) => json(path.endsWith("/web-0") ? { apiVersion: "v1", kind: "Pod", ...pod("web-0", { status: { message: huge } }) } : listOf("v1", "Pod", [pod("p", { status: { message: huge } })]));
  expect(await errorOf(list)).toEqual([413, false, "too_large", "object_bytes"]);
  expect(await errorOf(`${list}/web-0`)).toEqual([413, false, "too_large", "object_bytes"]);

  // 압축해 작게 온 답도 푼 크기로 센다.
  const bomb = Bun.gzipSync(Buffer.from(JSON.stringify(listOf("v1", "Pod", [pod("p", { x: "a ".repeat(1_500_000) })]))));
  api.answer = () => new Response(bomb, { headers: { "content-type": "application/json", "content-encoding": "gzip" } });
  expect(await errorOf(list)).toEqual([413, false, "too_large", "upstream_bytes"]);
});

test("relay: API 서버에는 한 번에 하나만 묻고, 자리를 못 얻은 요청은 묻지 않고 busy다", async () => {
  let inFlight = 0;
  let most = 0;
  api.answer = async () => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await Bun.sleep(50);
    inFlight -= 1;
    return json(pods(1));
  };
  const list = "/api/v1/namespaces/web/pods";
  expect((await Promise.all(Array.from({ length: 5 }, () => get(list)))).map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
  expect(most).toBe(1);
  // 앞의 둘이 자리를 쥔 채 멈추면 뒤의 것은 전체 기한(700ms) 안에 자리를 얻지 못한다.
  api.requests.length = 0;
  api.answer = () => Bun.sleep(3_000).then(() => json(pods(1)));
  const codes = (await Promise.all([errorOf(list), errorOf(list), errorOf(list)])).map(([, , code]) => code);
  expect(codes).toEqual(["upstream_timeout", "upstream_timeout", "busy"]);
  expect(api.requests).toHaveLength(2);
  // 자리가 샜으면 이 요청도 busy다.
  api.answer = () => json(pods(1));
  expect((await get(list)).status).toBe(200);
});

test("relay: 기한이 지나거나 부른 쪽이 끊으면 API 서버의 요청도 끊는다", async () => {
  const list = "/api/v1/namespaces/web/pods";
  let dropped = 0;
  api.answer = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        dropped += 1;
        resolve(json({}));
      });
    });
  expect((await errorOf(list))[2]).toBe("upstream_timeout");
  const socket = connect(relay.port, "127.0.0.1", () => socket.write(`GET ${list} HTTP/1.1\r\n${HOST[0]}\r\n\r\n`));
  while (api.requests.length < 2) await Bun.sleep(5);
  socket.destroy();
  // 중계의 기한(400ms)보다 먼저 끊긴다.
  const started = performance.now();
  while (audit.length < 2 && performance.now() - started < 300) await Bun.sleep(5);
  expect(audit.at(-1)).toMatchObject({ code: "client_closed", bytes: 0 });
  while (dropped < 2 && performance.now() - started < 2_000) await Bun.sleep(5);
  expect(dropped).toBe(2);
});

test("relay: 기록은 요청마다 한 줄이고 정한 칸만 있으며, 부른 쪽이 준 글을 싣지 않는다", async () => {
  api.answer = () => json(pods(1));
  const ok = await get("/api/v1/namespaces/web/pods?labelSelector=team%3Dcaller-text");
  await get("/api/v1/namespaces/web/secrets/caller-text");
  await get("/api/v1/namespaces/caller%2Ftext/pods");
  await get("/CALLER_TEXT");
  const at = new Date(clock).toISOString();
  const refused = { event: "observation", at, verb: null, status: 403, code: "forbidden", ms: expect.any(Number), bytes: expect.any(Number) } as const;
  expect(audit as unknown[]).toEqual([
    { event: "observation", at, verb: "list", resource: "pods", namespace: "web", status: 200, code: "ok", reason: null, bytes: Buffer.byteLength(ok.text), ms: expect.any(Number) },
    { ...refused, resource: "secrets", namespace: "web", reason: "resource_not_allowed" },
    { ...refused, resource: null, namespace: null, reason: "target_form" },
    { ...refused, resource: null, namespace: null, reason: "path_not_allowed" },
  ]);
  expect(/caller/i.test(JSON.stringify(audit))).toBe(false);
});
