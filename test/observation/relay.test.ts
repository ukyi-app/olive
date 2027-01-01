import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { connect } from "node:net";
import { type AuditLine, MAX_PAGES, PAGE_MAX_BYTES, type Relay, startRelay, type Success } from "../../src/observation/relay.ts";
import { type BriefPath, onlyRead } from "../../src/diagnosis/list-brief.ts";
import { makePki } from "../transport/certs.ts";
import { redact } from "../../src/observation/redact.ts";
import { type FakeApi, isStranger, json, type SeenRequest, send, startFakeApi } from "./fake-api.ts";
import { lines, startFakeVmauth } from "./fake-vmauth.ts";
import * as plants from "../secret-scan/plants.ts";

const AUTHORITY = "relay.test:8080";
const TOKEN = `fake-sa-token-${"x".repeat(20)}`;
const TOKEN_FILE = "/token";
const CA_FILE = "/ca.crt";

let api: FakeApi;
let relay: Relay;
let files: Record<string, string>;
let audit: AuditLine[];
let strangers: AuditLine[];
let clock = Date.parse("2026-01-02T03:04:05Z");

const readText = async (path: string) => {
  const text = files[path];
  if (text === undefined) throw new Error("없다");
  return text;
};
const record = (line: AuditLine) => void (isStranger(line) ? strangers : audit).push(line);
// 여기의 시험은 자유 글을 여는 모드의 답을 본다. 줄인 모드는 facts.test.ts가 본다.
const settings = () => ({ port: 0, authority: AUTHORITY, apiUrl: api.url, tokenFile: TOKEN_FILE, caFile: CA_FILE, freeText: true as const });

beforeAll(async () => {
  api = await startFakeApi();
  relay = await startRelay(settings(), { readText, audit: record, now: () => clock, upstreamWaitMs: 400, totalWaitMs: 700 });
});
afterAll(async () => {
  await relay.close();
  await api.close();
});
beforeEach(() => {
  api.requests.length = 0;
  api.answer = () => json({}, { status: 500 });
  audit = [];
  strangers = [];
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

// 글은 structured-merge-diff, apimachinery, kustomize를 실제로 돌려 얻은 것이다. 꼴이 어긋나지 않게 한 글자도 바꾸지 않는다. 패치 실패의 바깥 글만 kubectl의 형식으로 이었다.
const APPLY_FAILURES: readonly (readonly [string, string, string])[] = [
  ["목록 자리의 여러 줄 글", "error when serverside-apply \"/dev/shm/123\": failed to create typed patch object (web/web; apps/v1, Kind=Deployment): .containers[name=\"web\"].args: expected list, got &{set -e\nexec valkey-server --port 6379 --save hunterpw\n}", "error when serverside-apply \"/dev/shm/123\": failed to create typed patch object (web/web; apps/v1, Kind=Deployment): .containers[name=\"web\"].args: expected list, got [masked]"],
  ["목록 자리의 여러 줄 묶음", "error when serverside-apply \"/dev/shm/123\": failed to create typed patch object (web/web; apps/v1, Kind=Deployment): .containers[name=\"web\"].env: expected list, got &{map[PIN:line1\nhunterpw\nline3]}", "error when serverside-apply \"/dev/shm/123\": failed to create typed patch object (web/web; apps/v1, Kind=Deployment): .containers[name=\"web\"].env: expected list, got [masked]"],
  ["만들지 못한 패치", "error when applying patch \"/dev/shm/123\": creating patch with:\noriginal:\n{\"apiVersion\":\"apps/v1\",\"kind\":\"Deployment\",\"metadata\":{\"name\":\"web\",\"namespace\":\"web\"},\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"args\":null,\"env\":[{\"name\":\"A\",\"value\":\"old\"}],\"image\":\"ghcr.io/x/web:1\",\"name\":\"web\"}]}}}}\nmodified:\n{\"apiVersion\":\"apps/v1\",\"kind\":\"Deployment\",\"metadata\":{\"name\":\"web\",\"namespace\":\"web\"},\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"args\":null,\"env\":[{\"value\":\"hunterpw\"}],\"image\":\"ghcr.io/x/web:1\",\"name\":\"web\"}]}}}}\ncurrent:\n{\"apiVersion\":\"apps/v1\",\"kind\":\"Deployment\",\"metadata\":{\"name\":\"web\",\"namespace\":\"web\"},\"spec\":{\"template\":{\"spec\":{\"containers\":[{\"args\":null,\"env\":[{\"name\":\"A\",\"value\":\"old\"}],\"image\":\"ghcr.io/x/web:1\",\"name\":\"web\"}]}}}}\nfor: map: map[value:hunterpw] does not contain declared merge key: name", "error when applying patch \"/dev/shm/123\": creating patch with:\n[masked]\nfor: map: [masked]does not contain declared merge key: name"],
  ["kustomize의 읽지 못한 패치", "Error: trouble configuring builtin PatchTransformer with config: `\npatch: |-\n  spec:\n    template:\n      spec:\n        containers:\n        - name: web\n          env: [{name: PIN, value: hunterpw}]\n`: unable to parse SM or JSON patch from [patch: \"spec:\\n  template:\\n    spec:\\n      containers:\\n      - name: web\\n        env: [{name: PIN, value: hunterpw}]\"]", "Error: trouble configuring builtin PatchTransformer with config: `[masked]\n`: unable to parse SM or JSON patch from [patch: \"[masked]\"]"],
  ["따옴표가 든 패치", "Error: trouble configuring builtin PatchTransformer with config: `\npatch: |-\n  - op: add\n    path: /spec/x\n    value: \"hunterpw\ntarget:\n  kind: Deployment\n`: unable to parse SM or JSON patch from [patch: \"- op: add\\n  path: /spec/x\\n  value: \\\"hunterpw\"]", "Error: trouble configuring builtin PatchTransformer with config: `[masked]\n`: unable to parse SM or JSON patch from [patch: \"[masked]\"]"],
  ["kustomize의 대상 없는 패치", "Error: must specify a target for JSON patch [patch: \"- op: add\\n  path: /spec/x\\n  value: hunterpw\"]", "Error: must specify a target for JSON patch [patch: \"[masked]\"]"],
  ["kustomize의 literal", "Error: loading KV pairs: literal sources [hunterpw]: invalid literal source hunterpw, expected key=value", "Error: loading KV pairs: literal sources [[masked]]: invalid literal source [masked], expected key=value"],
  ["값이 없는 형 오류", "json: cannot unmarshal number into Go struct field EnvVar.spec.template.spec.containers.env.value of type string", "json: cannot unmarshal number into Go struct field EnvVar.spec.template.spec.containers.env.value of type string"],
];
const APPLICATION = "/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/a";
const DEPLOYMENT = "/apis/apps/v1/namespaces/web/deployments/web";
const POD = "/api/v1/namespaces/web/pods/web-0";

test("relay: 적용과 렌더링의 실패 글이 되풀이한 매니페스트의 값을 끝까지 가리고 까닭과 칸 이름은 남긴다", async () => {
  for (const [label, message, expected] of APPLY_FAILURES) {
    const status = { conditions: [{ type: "ComparisonError", message }], operationState: { phase: "Failed", syncResult: { resources: [{ kind: "Deployment", name: "web", status: "SyncFailed", message }] } } };
    api.answer = () => json({ apiVersion: "argoproj.io/v1alpha1", kind: "Application", metadata: { name: "a", namespace: "argocd" }, spec: { source: { repoURL: "https://git.example.com/x/y", path: "web" } }, status });
    const reply = await get(APPLICATION);
    const seen = (reply.body.object as { status: typeof status }).status;
    expect([label, reply.status, seen.operationState.syncResult.resources[0]!.message]).toEqual([label, 200, expected]);
    expect([label, seen.conditions[0]!.message]).toEqual([label, expected]);
    expect([label, reply.text.includes("hunterpw")]).toEqual([label, false]);
  }
});

test("relay: 답에 보이지 않는 옛 이미지의 조각과 호스트의 사용자 정보는 메시지에서도 지운다", async () => {
  const applied = JSON.stringify({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web" }, spec: { template: { spec: { containers: [{ name: "web", image: "x/hunterpw:1", env: [{ name: "PIN", value: "hunterpw" }] }] } } } });
  const metadata = { name: "web", namespace: "web", annotations: { "kubectl.kubernetes.io/last-applied-configuration": applied } };
  api.answer = () => json({ apiVersion: "apps/v1", kind: "Deployment", metadata, spec: { template: { spec: { containers: [{ name: "web", image: "x/web:1" }] } } }, status: { conditions: [{ type: "Progressing", message: "boom hunterpw x, pulled x/web:1" }] } });
  const old = await get(DEPLOYMENT);
  expect([old.status, old.text.includes("hunterpw"), old.text.includes('"message":"boom [masked] x, pulled x/web:1"')]).toEqual([200, false, true]);

  // env에는 없는 값이다. 호스트 칸만으로 메시지에서도 지워져야 한다.
  api.answer = () => json({ apiVersion: "v1", kind: "Pod", metadata: { name: "web-0", namespace: "web" }, spec: { containers: [{ name: "web", readinessProbe: { httpGet: { host: "app:hunterpw@db", path: "/" } } }] }, status: { message: "auth failed for hunterpw at db" } });
  const host = await get(POD);
  expect([host.status, host.text.includes("hunterpw"), host.text.includes('"host":"[masked]@db"'), host.text.includes('"message":"auth failed for [masked] at db"')]).toEqual([200, false, true, true]);
});

test("relay: 시각과 reason은 env 값과 같은 글이 들어도 그대로 남고, 문장이 든 reason은 가린다", async () => {
  const at = "2026-12-24T01:00:00Z";
  const env = ["2026", "Completed", "hunterpw"].map((value, i) => ({ name: `E${i}`, value }));
  const statusOf = (reason: string) => ({ startTime: at, reason, containerStatuses: [{ name: "web", state: { running: { startedAt: at } } }] });
  const answer = (reason: string) => () => json({ apiVersion: "v1", kind: "Pod", metadata: { name: "web-0", namespace: "web", creationTimestamp: at }, spec: { containers: [{ name: "web", env }] }, status: statusOf(reason) });
  api.answer = answer("Completed");
  const { status, body } = await get(POD);
  const seen = body.object as { metadata: { creationTimestamp: string }; status: object };
  expect([status, seen.metadata.creationTimestamp, seen.status]).toEqual([200, at, statusOf("Completed")]);
  api.answer = answer("denied for hunterpw");
  expect((await get(POD)).text.includes('"reason":"denied for [masked]"')).toBe(true);
});

test("relay: 보이지 않는 글자가 든 값은 메시지에 이스케이프로 적혀도 찾아 지운다", async () => {
  // 값과, Go의 %q나 JSON이 그 값을 적는 꼴.
  const forms: readonly (readonly [string, string])[] = [
    ["hunter\u00a0pw", "hunter\\u00a0pw"], ["hunter\u200bpw", "hunter\\u200bpw"], ["hunter\u0001pw", "hunter\\x01pw"], ["hunter\u0001pw", "hunter\\u0001pw"], ["hunterpw\u0001", "hunterpw\\x01"],
    ["hunter\u0007pw", "hunter\\apw"], ["hunter\bpw", "hunter\\bpw"], ["hunter\fpw", "hunter\\fpw"], ["hunter\vpw", "hunter\\vpw"], ["hunter\u0001pw", "hunter\\\\x01pw"],
    // 역슬래시 바로 뒤가 값의 첫 글자일 수도 있다.
    ["bobhunterpw", "\\bobhunterpw"],
  ];
  for (const [value, written] of forms) {
    const message = `saw "${written}" here`;
    api.answer = () => json({ apiVersion: "v1", kind: "Pod", metadata: { name: "web-0", namespace: "web" }, spec: { containers: [{ name: "web", env: [{ name: "A", value }] }] }, status: { message } });
    const { status, body } = await get(POD);
    const seen = (body.object as { status: { message: string } }).status.message;
    expect([written, status, seen.replace("\\[", "[")]).toEqual([written, 200, 'saw "[masked]" here']);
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
  const status = (code: number, reason?: string) => () => json({ kind: "Status", message: secret, reason }, { status: code });
  const cases: readonly (readonly [string, () => Response | Promise<Response>, number, object])[] = [
    ["400", status(400), 422, { code: "upstream_rejected" }],
    ["401", status(401), 502, { code: "upstream_failed", reason: "unauthorized", status: 401 }],
    ["403", status(403), 502, { code: "upstream_forbidden" }],
    ["404", status(404, "NotFound"), 404, { code: "not_found" }],
    // API 서버가 없다고 적지 않은 404는 주소나 경로가 틀린 것일 수 있다.
    ["까닭 없는 404", status(404), 502, { code: "upstream_failed", reason: "status", status: 404 }],
    ["다른 서버의 404", () => new Response(secret, { status: 404 }), 502, { code: "upstream_failed", reason: "status", status: 404 }],
    ["너무 큰 404", () => new Response("x".repeat(3 * 1024 * 1024), { status: 404 }), 413, { code: "too_large", reason: "upstream_bytes" }],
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
  const leaky = await startRelay(settings(), { readText, audit: record, redact: (value) => ({ value, fields: 0, findings: {} }) });
  try {
    for (const [message, status] of [[plants.EMAIL, 500], ["fatal:\ngit@github.com: denied", 200]] as const) {
      api.answer = ({ path }) => json(path.endsWith("/web-0") ? { apiVersion: "v1", kind: "Pod", ...pod("web-0", { status: { message } }) } : listOf("v1", "Pod", [pod("web-0", { status: { message } })]));
      for (const target of ["/api/v1/namespaces/web/pods/web-0", "/api/v1/namespaces/web/pods", "/api/v1/pods?view=brief"]) {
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

test("relay: 요약할 목록은 요약이 읽는 칸만 남긴 크기로 잘라 끝의 항목까지 보이고, 덜어 낸 칸의 값도 메시지에서 가린다", async () => {
  const secret = plants.plain("env");
  const noted = plants.plain("annotation");
  const spec = { containers: [{ name: "app", env: [{ name: "TOKEN", value: secret }, ...Array.from({ length: 80 }, (_, i) => ({ name: `E${i}`, value: "v".repeat(40) }))] }], volumes: Array.from({ length: 20 }, (_, i) => ({ name: `v${i}`, configMap: { name: `${"c".repeat(100)}${i}` } })) };
  const message = `rejected ${secret} and ${noted} from ${plants.EMAIL} with ${plants.GITHUB_TOKEN}`;
  const item = (i: number) => ({
    metadata: { name: `p-${i}`, namespace: "web", annotations: { note: noted, filler: "가 ".repeat(1_000) } },
    spec,
    status: { phase: "Running", message, containerStatuses: [{ name: "app", ready: i < 59, restartCount: 0, state: i < 59 ? { running: {} } : { waiting: { reason: "CrashLoopBackOff", message } }, lastState: {} }] },
  });
  const all = Array.from({ length: 60 }, (_, i) => item(i));
  api.answer = ({ path }) => json(path.endsWith("/p-59") ? { apiVersion: "v1", kind: "Pod", ...item(59) } : listOf("v1", "Pod", all));
  const PODS = "/api/v1/pods";
  expect((await get(PODS)).body.truncated).toMatchObject({ reason: "page_bytes", received: 60 });
  const { status, text, body } = await get(`${PODS}?view=brief`);
  const items = (body.object as { items: { metadata: { name: string } }[] }).items;
  expect([status, body.complete, body.truncated, items.length, items.at(-1)!.metadata.name]).toEqual([200, true, null, 60, "p-59"]);
  for (const planted of [secret, noted, plants.EMAIL, plants.GITHUB_TOKEN]) expect([planted, text.includes(planted)]).toEqual([planted, false]);
  const limited = (await get(`${PODS}?view=brief&limit=1`)).body;
  expect([limited.complete, limited.continue, limited.truncated]).toEqual([false, null, { reason: "page_items", shown: 1, received: 60 }]);
  // 남긴 칸은 전체를 준 답의 같은 칸과 글자까지 같다.
  const whole = (await get("/api/v1/namespaces/web/pods/p-59")).body.object;
  expect(items.at(-1) as unknown).toEqual(onlyRead(PODS, whole));
  expect(JSON.stringify(items.at(-1))).toContain("rejected [masked] and [masked] from");

  const app = {
    apiVersion: "argoproj.io/v1alpha1", kind: "Application", metadata: { name: "web", namespace: "argocd" },
    spec: { source: { helm: { parameters: [{ name: "password", value: secret }] } } },
    status: { sync: { status: "OutOfSync" }, health: { status: "Degraded", message: `bad ${secret}` }, operationState: { phase: "Failed", message: `helm --set password=${secret} failed` }, conditions: [{ type: "SyncError", message }], resources: [{ kind: "Deployment", name: "web" }] },
  };
  const APPS: BriefPath = "/apis/argoproj.io/v1alpha1/applications";
  api.answer = ({ path }) => json(path.endsWith("/web") ? app : listOf("argoproj.io/v1alpha1", "Application", [app]));
  const brief = await get(`${APPS}?view=brief`);
  expect([brief.text.includes(secret), (brief.body.object as { items: unknown[] }).items]).toEqual([false, [onlyRead(APPS, (await get("/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/web")).body.object)]]);
  // 이 매개변수는 API 서버로도 기록으로도 가지 않는다.
  expect([api.requests.some(({ query }) => "view" in query), JSON.stringify(audit).includes("brief")]).toEqual([false, false]);
});

test("relay: 요약의 칸만 달라는 말은 요약할 전체 목록에서만 받고, 앞쪽과 다른 꼴로는 이어 읽지 못한다", async () => {
  const containers = [{ name: "app" }];
  api.answer = ({ query }) => json(query.continue === "next" ? listOf("v1", "Pod", [pod("second", { spec: { nodeName: "node-a", containers } })]) : pods(1, { continue: "next" }));
  for (const target of ["/api/v1/namespaces/web/pods?view=brief", "/api/v1/namespaces/web/pods/web-0?view=brief", "/api/v1/services?view=brief", "/api/v1/nodes?view=brief", "/apis/batch/v1/jobs?limit=5&view=brief"]) {
    expect([target, ...(await errorOf(target))]).toEqual([target, 403, false, "forbidden", "query_not_allowed"]);
  }
  for (const query of ["view=full", "view=", "view"]) expect([query, ...(await errorOf(`/api/v1/pods?${query}`))]).toEqual([query, 403, false, "forbidden", "query_value"]);
  expect(api.requests).toEqual([]);

  for (const [first, other] of [["&view=brief", ""], ["", "&view=brief"]] as const) {
    const cursor = (await get(`/api/v1/pods?limit=1${first}`)).body.continue;
    expect([first, await errorOf(`/api/v1/pods?continue=${cursor}${other}`)]).toEqual([first, [410, false, "cursor_expired", undefined]]);
    const { status, body } = await get(`/api/v1/pods?continue=${cursor}${first}`);
    const spec = first === "" ? { nodeName: "node-a", containers } : { containers: [{}] };
    expect([first, status, body.complete, body.continue, body.object]).toEqual([first, 200, true, null, listOf("v1", "Pod", [pod("second", { spec })])]);
  }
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
  // 앞의 것이 400ms에 끊겨 자리를 놓으면 뒤의 것은 전체 기한(700ms)의 남은 동안만 기다린다.
  api.requests.length = 0;
  api.answer = () => Bun.sleep(3_000).then(() => json(pods(1)));
  const codes = (await Promise.all([errorOf(list), errorOf(list)])).map(([, , code]) => code);
  expect(codes).toEqual(["upstream_timeout", "upstream_timeout"]);
  expect(api.requests).toHaveLength(2);

  // 자리를 쥔 요청은 늦어도 자기 기한에 자리를 놓아, 바로 뒤에 온 요청의 기한과 거의 같은 때가 된다.
  // 그 기한을 서지 않게 바꿔, 기다리는 요청의 기한이 반드시 먼저 오게 한다.
  const endless = spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  const reading = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const stuck = await startRelay(settings(), {
    readText: async (path) => {
      reading.resolve();
      await gate.promise;
      return readText(path);
    },
    audit: record,
    upstreamWaitMs: 400,
    totalWaitMs: 700,
  });
  try {
    api.requests.length = 0;
    api.answer = () => json(pods(1));
    const holder = get(list, HOST, stuck.port);
    await reading.promise;
    const waited = await get(list, HOST, stuck.port);
    expect([waited.status, waited.body.error?.code, api.requests.length]).toEqual([503, "busy", 0]);
    gate.resolve();
    await holder;
    // 자리가 샜으면 이 요청도 busy다.
    expect((await get(list, HOST, stuck.port)).status).toBe(200);
  } finally {
    endless.mockRestore();
    await stuck.close();
  }
});

test("relay: 토큰이나 CA 읽기가 멈춰도 기한에 자리를 놓아 다음 조회가 되고, 늦게 끝난 읽기로 보내지 않는다", async () => {
  const list = "/api/v1/namespaces/web/pods";
  const vmauth = startFakeVmauth();
  vmauth.answer = () => lines({ _msg: "fine" });
  for (const stalled of [TOKEN_FILE, CA_FILE]) {
    let gate = Promise.withResolvers<void>();
    let reads = 0;
    const slow = await startRelay({ ...settings(), logsMetricsUrl: vmauth.url }, {
      readText: async (path) => {
        if (path === stalled) {
          reads += 1;
          await gate.promise;
        }
        return readText(path);
      },
      audit: record,
      upstreamWaitMs: 200,
      totalWaitMs: 600,
    });
    try {
      api.requests.length = 0;
      api.answer = () => json(pods(1));
      const stuck = get(list, HOST, slow.port);
      const logs = await get("/logs/query?query=*", HOST, slow.port);
      expect([stalled, logs.status, (await stuck).body.error?.code]).toEqual([stalled, 200, "upstream_timeout"]);
      // 멈춘 읽기는 쌓이지 않고, 준비 확인도 기한 안에 답한다.
      expect([stalled, (await get(list, HOST, slow.port)).status, (await send(slow.port, "GET /readyz HTTP/1.1", ["Host: x"])).status, reads]).toEqual([stalled, 504, 503, 1]);
      gate.resolve();
      await Bun.sleep(20);
      expect([stalled, api.requests.length]).toEqual([stalled, 0]);
      gate = Promise.withResolvers<void>();
      gate.resolve();
      expect([stalled, (await get(list, HOST, slow.port)).status, reads]).toEqual([stalled, 200, 2]);
    } finally {
      await slow.close();
    }
  }
  await vmauth.close();
});

test("relay: 기한이 지나거나 부른 쪽이 끊으면 API 서버의 요청도 끊는다", async () => {
  const list = "/api/v1/namespaces/web/pods";
  // 답하지 않는 API 서버. 요청이 닿은 때와 중계가 그 요청을 끊은 때를 알린다.
  const hang = () => {
    const arrived = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<void>();
    api.answer = ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          dropped.resolve();
          resolve(json({}));
        });
        arrived.resolve();
      });
    return { arrived: arrived.promise, dropped: dropped.promise };
  };
  const expired = hang();
  expect((await errorOf(list))[2]).toBe("upstream_timeout");
  await expired.dropped;

  // 이 중계의 기한은 시험의 제한 시간보다 길다. 아래의 기록과 끊김은 부른 쪽이 끊었을 때만 온다.
  const lines: AuditLine[] = [];
  const recorded = Promise.withResolvers<void>();
  const patient = await startRelay(settings(), {
    readText,
    audit: (line) => {
      if (isStranger(line)) return;
      lines.push(line);
      recorded.resolve();
    },
    upstreamWaitMs: 60_000,
    totalWaitMs: 60_000,
  });
  try {
    const left = hang();
    const socket = connect(patient.port, "127.0.0.1", () => socket.write(`GET ${list} HTTP/1.1\r\n${HOST[0]}\r\n\r\n`));
    await left.arrived;
    socket.destroy();
    await Promise.all([recorded.promise, left.dropped]);
    expect(lines).toMatchObject([{ code: "client_closed", bytes: 0 }]);
  } finally {
    await patient.close();
  }
});

test("relay: 기록은 요청마다 한 줄이고 정한 칸만 있으며, 부른 쪽이 준 글을 싣지 않는다", async () => {
  api.answer = () => json(pods(1));
  const ok = await get("/api/v1/namespaces/web/pods?labelSelector=team%3Dcaller-text");
  await get("/api/v1/namespaces/web/secrets/caller-text");
  await get("/api/v1/callertext");
  await get("/api/v1/namespaces/caller%2Ftext/pods");
  await get("/CALLER_TEXT");
  // 다른 Host로 온 요청도 기록되지만 이 시험이 보낸 것만이라고 할 수 없어 줄 수는 세지 않는다.
  await get("/", [`Host: 127.0.0.1:${relay.port}`]);
  const at = new Date(clock).toISOString();
  const refused = { event: "observation", at, verb: null, status: 403, code: "forbidden", ms: expect.any(Number), bytes: expect.any(Number) } as const;
  expect(audit as unknown[]).toEqual([
    { event: "observation", at, verb: "list", resource: "pods", namespace: "web", status: 200, code: "ok", reason: null, bytes: Buffer.byteLength(ok.text), ms: expect.any(Number) },
    { ...refused, resource: "secrets", namespace: "web", reason: "resource_not_allowed" },
    { ...refused, resource: null, namespace: null, reason: "resource_not_allowed" },
    { ...refused, resource: null, namespace: null, reason: "target_form" },
    { ...refused, resource: null, namespace: null, reason: "path_not_allowed" },
  ]);
  expect(strangers as unknown[]).toContainEqual({ ...refused, resource: null, namespace: null, reason: "host_not_allowed" });
  expect(/caller/i.test(JSON.stringify(audit))).toBe(false);
});
