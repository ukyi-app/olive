import { expect, test } from "bun:test";
import { redact, RedactionError } from "../../src/observation/redact.ts";
import * as plants from "../secret-scan/plants.ts";

const { plain } = plants;
const shown = (value: unknown, kind = "Pod") => JSON.stringify(redact(value, kind));

// 자리로 가리는 칸에는 꼴로 알 수 없는 평범한 값을 심는다. 비밀 검사가 우연히 잡아 자리 규칙의 고장을 숨기지 않게 한다.
const podSpec = () => ({
  containers: [
    {
      name: "web",
      image: `ghcr.io/example/web@sha256:${"0a".repeat(32)}`,
      command: ["/bin/sh", "-c", plain("command")],
      args: [plain("args")],
      env: [
        { name: "DB_PASSWORD", value: plain("env") },
        { name: "API", valueFrom: { secretKeyRef: { name: "web-env", key: "API" } } },
      ],
      envFrom: [{ secretRef: { name: "web-env" } }],
      livenessProbe: { exec: { command: ["check", plain("probe")] }, periodSeconds: 10 },
      readinessProbe: { httpGet: { path: `/ready?key=${plain("probe-query")}`, port: 8080, httpHeaders: [{ name: "X-Auth", value: plain("header") }] } },
      startupProbe: { httpGet: { path: "/start", port: 8080 } },
      lifecycle: { preStop: { exec: { command: [plain("lifecycle")] } } },
    },
  ],
  initContainers: [{ name: "init", image: "ghcr.io/example/init:v1", env: [{ name: "A", value: plain("init-env") }] }],
  ephemeralContainers: [{ name: "debug", command: [plain("ephemeral")] }],
  volumes: [{ name: "token", secret: { secretName: "web-tls" } }],
});

test("redact: 파드와 모든 PodTemplate의 env·command·args·probe·lifecycle·헤더 값을 가리고 이름과 참조는 남긴다", () => {
  const pod = { kind: "Pod", metadata: { name: "web-0" }, spec: podSpec() };
  const cronJob = { kind: "CronJob", spec: { schedule: "0 3 * * *", jobTemplate: { spec: { template: { spec: podSpec() } } } } };
  for (const [kind, object] of [["Pod", pod], ["CronJob", cronJob]] as const) {
    const out = shown(object, kind);
    expect([kind, out.includes("plainfake")]).toEqual([kind, false]);
    for (const kept of ["DB_PASSWORD", "secretKeyRef", "web-env", "X-Auth", "web-tls", "/start", `sha256:${"0a".repeat(32)}`, '"periodSeconds":10']) {
      expect([kind, kept, out.includes(kept)]).toEqual([kind, kept, true]);
    }
  }
  const container = (redact(pod, "Pod").value as typeof pod).spec.containers[0]!;
  // 배열 길이는 남아 선언과 견줄 수 있다.
  expect(container.command).toEqual(["[masked]", "[masked]", "[masked]"]);
  expect(container.readinessProbe.httpGet.path).toBe("/ready?[masked]");
});

test("redact: 모든 깊이의 annotation은 키만 남기고 managedFields는 없앤다", () => {
  const lastApplied = JSON.stringify({ spec: podSpec() });
  const metadata = {
    name: "web",
    annotations: { "kubectl.kubernetes.io/last-applied-configuration": lastApplied, "example.com/note": plain("annotation") },
    managedFields: [{ manager: plain("manager"), fieldsV1: {} }],
  };
  const out = shown({ metadata, spec: { template: { metadata, spec: podSpec() } } }, "Deployment");
  expect(out.includes("plainfake")).toBe(false);
  expect(out.includes("managedFields")).toBe(false);
  expect(out.split("kubectl.kubernetes.io/last-applied-configuration")).toHaveLength(3);
});

const argoSource = (label: string) => ({
  repoURL: `https://bot:${plain(`${label}-userinfo`)}@git.example.com/org/repo.git?token=${plain(`${label}-query`)}`,
  path: "apps/web",
  chart: "web",
  targetRevision: "4f1c9a7be0d24c6f8a3b5d7e9f1a2b3c4d5e6f70",
  helm: {
    releaseName: "web",
    valueFiles: ["values.yaml"],
    values: `db: ${plain(`${label}-values`)}`,
    valuesObject: { db: { [plain(`${label}-values-key`)]: plain(`${label}-values-object`) } },
    parameters: [{ name: "image.tag", value: plain(`${label}-parameter`), forceString: true }],
    fileParameters: [{ name: "file", path: "files/x" }],
    addedLater: plain(`${label}-helm-new`),
  },
  kustomize: { images: ["web=ghcr.io/example/web:v2"], patches: [{ patch: plain(`${label}-patch`) }], commonAnnotations: { a: plain(`${label}-common`) } },
  directory: { recurse: true, jsonnet: { extVars: [{ name: "v", value: plain(`${label}-jsonnet`) }], tlas: [{ name: "t", value: plain(`${label}-tla`) }] } },
  plugin: { name: "render", env: [{ name: "P", value: plain(`${label}-plugin-env`) }], parameters: [{ name: "q", string: plain(`${label}-plugin`), map: { a: plain(`${label}-map`) } }] },
});

test("redact: Argo source의 values·parameters·plugin·inline 설정을 history·operation·comparedTo 사본까지 가린다", () => {
  const application = {
    metadata: { name: "web", namespace: "argocd" },
    spec: { source: argoSource("spec"), sources: [argoSource("sources")], info: [{ name: "note", value: plain("info") }] },
    operation: { sync: { revision: "HEAD", source: argoSource("operation"), manifests: [plain("manifest")] }, info: [{ name: "why", value: plain("op-info") }] },
    status: {
      health: { status: "Degraded", message: "waiting for rollout" },
      sync: { status: "OutOfSync", comparedTo: { source: argoSource("compared") } },
      history: [{ id: 3, deployedAt: "2026-01-02T03:04:05Z", source: argoSource("history") }],
      operationState: { phase: "Failed", message: 'Deployment.apps "web" is invalid: spec.template.spec.containers[0].env[0].value: Invalid value: "' + plain("rejected") + '": must be a string', operation: { sync: { sources: [argoSource("state")] } } },
    },
  };
  const out = shown(application, "Application");
  expect(out.match(/plainfake-[a-z-]+/g)).toBe(null);
  for (const kept of ["https://git.example.com/org/repo.git", "apps/web", "4f1c9a7be0d24c6f8a3b5d7e9f1a2b3c4d5e6f70", "image.tag", "values.yaml", "ghcr.io/example/web:v2", "Degraded", "OutOfSync", "2026-01-02T03:04:05Z", "env[0].value: Invalid value: [masked]: must be a string"]) {
    expect([kept, out.includes(kept)]).toEqual([kept, true]);
  }
});

test("redact: ExternalSecret 템플릿의 값과 inline 글을 가리고 참조 키와 상태는 남긴다", () => {
  const out = shown(
    {
      spec: {
        data: [{ secretKey: "DB_PASSWORD", remoteRef: { key: "/web/DB_PASSWORD", property: "value" } }],
        target: { name: "web-env", template: { type: "Opaque", metadata: { annotations: { a: plain("template-annotation") } }, data: { URL: plain("template") }, templateFrom: [{ literal: plain("literal") }, { configMap: { name: "tpl", items: [{ key: "k" }] } }] } },
      },
      status: { refreshTime: "2026-01-02T03:04:05Z", conditions: [{ type: "Ready", status: "False", reason: "SecretSyncedError", message: "could not get secret data from provider" }] },
    },
    "ExternalSecret",
  );
  expect(out.includes("plainfake")).toBe(false);
  for (const kept of ["/web/DB_PASSWORD", '"secretKey":"DB_PASSWORD"', "web-env", '"URL":"[masked]"', "SecretSyncedError", "could not get secret data from provider", '"name":"tpl"']) {
    expect([kept, out.includes(kept)]).toEqual([kept, true]);
  }
});

test("redact: 인증서 자원의 발급 토큰과 속을 볼 수 없는 base64 칸을 가리고 도메인과 상태는 남긴다", () => {
  const challenge = {
    spec: { dnsName: "web.example.com", type: "DNS-01", key: plain("challenge-key"), token: plain("challenge-token"), solver: { dns01: { cloudflare: { apiTokenSecretRef: { name: "dns", key: "api-token" } }, webhook: { solverName: "s", config: { any: plain("webhook") } } } } },
    status: { state: "pending", reason: "Waiting for DNS-01 challenge propagation", presented: true },
  };
  const order = { spec: { request: plain("csr"), dnsNames: ["web.example.com"] }, status: { state: "pending", certificate: plain("cert"), authorizations: [{ identifier: "web.example.com", challenges: [{ type: "http-01", token: plain("order-token") }] }] } };
  const ingress = { spec: { rules: [{ http: { paths: [{ path: `/.well-known/acme-challenge/${plain("path")}` }] } }] } };
  for (const [kind, object, kept] of [
    ["Challenge", challenge, ["web.example.com", "DNS-01", "pending", "Waiting for DNS-01 challenge propagation", '"key":"api-token"']],
    ["Order", order, ["web.example.com", "http-01"]],
    ["Ingress", ingress, ["/.well-known/acme-challenge/[masked:credential]"]],
  ] as const) {
    const out = shown(object, kind);
    expect([kind, out.includes("plainfake")]).toEqual([kind, false]);
    for (const text of kept) expect([kind, text, out.includes(text)]).toEqual([kind, text, true]);
  }
});

test("redact: DB 초기화 SQL과 접속 값을 가리고 접속 대상은 남긴다", () => {
  const out = shown(
    { spec: { bootstrap: { initdb: { database: "app", postInitApplicationSQL: [plain("sql")] } }, externalClusters: [{ name: "old", connectionParameters: { host: "old-rw", user: "app", password: plain("connection"), options: plain("options") } }], postgresql: { parameters: { max_connections: "100" } } }, status: { phase: "Cluster in healthy state", readyInstances: 1 } },
    "Cluster",
  );
  expect(out.includes("plainfake")).toBe(false);
  for (const kept of ["old-rw", '"max_connections":"100"', "Cluster in healthy state", '"readyInstances":1']) expect([kept, out.includes(kept)]).toEqual([kept, true]);
});

test("redact: 이벤트 메시지, 처음 보는 칸, JSON 키의 비밀 꼴을 가리고 나머지 글은 남긴다", () => {
  const secrets = [plants.GITHUB_TOKEN, plants.MODEL_KEY, plants.JWT, plants.EMAIL, plants.TAILNET_HOST, plants.TAILSCALE_IP, plants.RANDOM_TOKEN];
  for (const secret of secrets) {
    const out = shown({
      message: `Back-off restarting failed container: ${secret}`,
      note: secret,
      reason: "BackOff",
      firstSeenField: { nested: [{ deep: `x ${secret}` }] },
      labels: { [secret]: "a", [`${secret}/x`]: "b" },
    }, "Event");
    expect([secret, out.includes(secret)]).toEqual([secret, false]);
    expect(out.includes("Back-off restarting failed container: [masked:")).toBe(true);
    expect(out.includes('"reason":"BackOff"')).toBe(true);
    // 가린 키 둘이 하나로 합쳐져 값이 사라지지 않는다.
    expect(Object.values((JSON.parse(out).value as { labels: object }).labels)).toEqual(["a", "b"]);
  }
});

// 칸에서 가린 값이 쿠버네티스와 Argo가 만드는 메시지로 되풀이해 나오는 꼴들. 값은 꼴이 없어 비밀 검사로는 잡히지 않는다.
test("redact: 메시지가 되풀이하는 칸 값(거절한 값, 훅 명령, 프로브 주소의 질의, helm 인자)을 가리고 까닭은 남긴다", () => {
  const cases: readonly (readonly [string, string])[] = [
    [`Pod "web-0" is invalid: spec.containers[0].env[0].value: Invalid value: "${plain("a")} \\"x\\": y": must be a string`, 'Pod "web-0" is invalid: spec.containers[0].env[0].value: Invalid value: [masked]: must be a string'],
    [`spec.env: Invalid value: core.EnvVar{Name:"X", Value:"pw: ${plain("b")}"}: field is immutable`, "spec.env: Invalid value: [masked]: field is immutable"],
    [`spec.env: Invalid value: {"name":"X","value":"pw: ${plain("c")} cut in the mid`, "spec.env: Invalid value: [masked]"],
    [`spec.env[1].name: Duplicate value: "${plain("d")}"`, "spec.env[1].name: Duplicate value: [masked]"],
    [`Exec lifecycle hook ([/bin/sh -c echo ${plain("e")} > /x]) for Container "web" failed - error: command '/bin/sh -c echo ${plain("e")} > /x' exited with 137: , message: ""`, `Exec lifecycle hook ([masked]) for Container "web" failed - error: command '[masked]' exited with 137: , message: ""`],
    [`Readiness probe failed: Get "http://10.42.0.9:8080/ready?key=${plain("f")}": dial tcp 10.42.0.9:8080: connect: connection refused`, 'Readiness probe failed: Get "http://10.42.0.9:8080/ready?[masked]": dial tcp 10.42.0.9:8080: connect: connection refused'],
    [`\`helm template . --name-template web --set db.user=${plain("g")} --set-string=db.x='${plain("h")} y' --include-crds\` failed exit status 1: Error: chart not found`, "`helm template . --name-template web --set [masked] --set-string [masked] --include-crds` failed exit status 1: Error: chart not found"],
  ];
  for (const [message, expected] of cases) expect((redact({ message }, "Event").value as { message: string }).message).toBe(expected);
});

test("redact: Challenge의 key와 token은 상태 메시지에 되풀이돼도 가린다", () => {
  const [key, token] = [plain("challenge-key"), plain("challenge-token")];
  const out = shown({ spec: { key, token, dnsName: "web.example.com" }, status: { reason: `expected "${key}" but got "404" for ${token}` } }, "Challenge");
  expect(out.includes("plainfake")).toBe(false);
  expect(out.includes('but got \\"404\\" for [masked]')).toBe(true);
  // 짧은 값은 글에서 찾아 지우지 않으므로(흔한 글자와 겹친다) 칸의 자리로만 가려진다.
  expect(shown({ spec: { key: "k9f", token: "t8e" } }, "Challenge")).toBe('{"value":{"spec":{"key":"[masked]","token":"[masked]"}},"fields":2,"findings":{}}');
});

test("redact: 이름이 비밀인 칸은 꼴과 형을 가리지 않고 가리고, 같은 이름의 참조 객체는 남긴다", () => {
  const out = shown({ spec: { newThing: { password: plain("password"), token: 12345678, apiKey: [plain("list")], secret: { name: "web-tls" }, privateKey: { algorithm: "ECDSA" } } } }, "Cluster");
  expect(out.includes("plainfake") || out.includes("12345678")).toBe(false);
  for (const kept of ['"secret":{"name":"web-tls"}', '"algorithm":"ECDSA"']) expect([kept, out.includes(kept)]).toEqual([kept, true]);
});

test("redact: 이름과 값이 따로인 묶음은 이름이 비밀을 뜻할 때 값을 가리고, 다른 설정 값은 남긴다", () => {
  const out = shown({ spec: { servers: [{ name: "old", options: [{ name: "password", value: plain("option") }, { name: "host", value: "old-rw" }] }], dnsConfig: { options: [{ name: "ndots", value: "5" }] } } }, "Database");
  expect(out.includes("plainfake")).toBe(false);
  for (const kept of ['{"name":"host","value":"old-rw"}', '{"name":"ndots","value":"5"}']) expect([kept, out.includes(kept)]).toEqual([kept, true]);
});

test("redact: 자리를 짚지 못하는 글은 그 칸을 통째로 가리고 센다", () => {
  const pieces = plants.GITHUB_TOKEN.match(/.{1,10}/g)!;
  const result = redact({ message: pieces.join('" + "') }, "Event");
  expect({ ...(result.value as object) }).toEqual({ message: "[masked:blocked]" });
  expect(result.findings).toEqual({ blocked: 1 });
});

test("redact: __proto__ 키는 보통 칸으로 남고, 너무 깊은 객체는 던진다", () => {
  expect(JSON.stringify(redact(JSON.parse('{"__proto__":{"env":[{"name":"A","value":"x"}]}}'), "Pod").value)).toBe('{"__proto__":{"env":[{"name":"A","value":"[masked]"}]}}');
  let deep: unknown = "x";
  for (let i = 0; i < 100; i += 1) deep = { a: deep };
  expect(() => redact(deep, "Pod")).toThrow(RedactionError);
});
