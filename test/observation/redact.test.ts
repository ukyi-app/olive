import { expect, test } from "bun:test";
import { redact, RedactionError } from "../../src/observation/redact.ts";
import { fastest } from "../fastest.ts";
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

test("redact: 이벤트·오류 메시지와 칸 이름에 색 코드가 끼어도 가린다", () => {
  const secret = plain("colored");
  const red = (text: string) => `\u001b[31m${text}\u001b[0m`;
  const event = { kind: "Event", message: `failed: ${red("password")}=${secret}, ${red(plants.AWS_KEY)}` };
  const pod = {
    spec: { containers: [{ name: "web", env: [{ name: "A", value: secret }] }] },
    status: { message: `echo ${red(secret.slice(0, 5))}${secret.slice(5)}`, [red("db_password")]: plain("named"), options: [{ name: `${red("to")}ken`, value: plain("pair") }] },
  };
  for (const [kind, object] of [["Event", event], ["Pod", pod]] as const) {
    const out = shown(object, kind);
    expect([kind, out.match(/fake-(?:colored|named|pair)/g), out.includes(plants.AWS_KEY)]).toEqual([kind, null, false]);
  }
  expect((redact(event, "Event").value as typeof event).message).toBe("failed: password=[masked:assignment], [masked:credential]");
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

test("redact: 쿠버네티스 객체의 쿠키 설정 묶음과 toleration의 key·value는 이름이 닮아도 남긴다", () => {
  const spec = { services: [{ sticky: { cookie: { name: "lvl1", secure: true, httpOnly: true } } }], tolerations: [{ key: "auth-node", value: "yes" }], authorization: { mode: "Webhook" } };
  expect(redact({ spec }, "IngressRoute").value).toEqual({ spec });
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
    [`\`helm template . --name-template web --set db.user=${plain("g")} --set-string db.x=${plain("h")} y --include-crds\` failed exit status 1: Error: chart not found`, "`helm template . --name-template web --set [masked] --set-string [masked] --include-crds` failed exit status 1: Error: chart not found"],
  ];
  for (const [message, expected] of cases) expect((redact({ message }, "Event").value as { message: string }).message).toBe(expected);
});

// 원래 칸이 같은 객체에 없는 이벤트와 조건. 꼴은 kubelet, CRI 클라이언트, structured-merge-diff, apimachinery의 소스가 만드는 글이고, 값은 비밀 검사가 모르는 평범한 낱말이다.
const messageOf = (message: string) => (redact({ message }, "Event").value as { message: string }).message;
const PIN = "73519284";
const SET_ORDER = "$setElementOrder list:\n[map[name:A] map[name:B]]\n";
const ECHOED: readonly (readonly [string, string, string])[] = [
  ["프로브 시간 초과", 'Liveness probe failed: command timed out: "sh -c valkey-cli -a hunterpw ping" timed out after 1s', 'Liveness probe failed: command timed out: "[masked]" timed out after 1s'],
  ["따옴표가 든 명령", 'Liveness probe failed: command timed out: "sh -c \\"x\\" hunterpw \\\\" timed out after 1s', 'Liveness probe failed: command timed out: "[masked]" timed out after 1s'],
  ["다른 메시지에 %q로 담긴 시간 초과", 'failed - error: x, message: "command timed out: \\"sh -c \\\\\\"x\\\\\\" hunterpw\\" timed out after 1s"', 'failed - error: x, message: "command timed out: \\"[masked]\\" timed out after 1s"'],
  ["잘린 시간 초과", 'Liveness probe failed: command timed out: "sh -c valkey-cli hunterpw \\', 'Liveness probe failed: command timed out: "[masked]'],
  ["옛 시간 초과", 'Readiness probe failed: command "sh -c hunterpw" timed out', 'Readiness probe failed: command "[masked]" timed out'],
  ["시작 실패", 'Error: failed to start container "web": exec: "/app/run --pin hunterpw": stat /app/run --pin hunterpw: no such file or directory: unknown', 'Error: failed to start container "web": exec: "[masked]": stat [masked]: no such file or directory: unknown'],
  ["PATH에 없음", 'exec: "hunterpw": executable file not found in $PATH: unknown', 'exec: "[masked]": executable file not found in $PATH: unknown'],
  ["helm --set의 공백", "`helm template . --name-template web --set pw=correct horse --bad hunterpw --set-string x=y hunterpw --include-crds` failed exit status 1: Error: chart", "`helm template . --name-template web --set [masked] --set-string [masked] --include-crds` failed exit status 1: Error: chart"],
  ["잘린 helm --set", "`helm template . --set-json a={\"b\": \"hunterpw", "`helm template . --set-json [masked]"],
  ["서버 쪽 적용의 수", '.spec.containers[name="web"].env[name="PIN"].value: expected string, got &value.valueUnstructured{Value:' + PIN + "}", '.spec.containers[name="web"].env[name="PIN"].value: expected string, got [masked]}'],
  ["앞말이 다른 valueUnstructured", 'invalid value.valueUnstructured{Value:map[string]interface {}{"a":"} hunterpw"}}\nnext line', "invalid value.valueUnstructured{[masked]}\nnext line"],
  ["전략 병합의 순서", "The order in patch list:\n[map[name:A value:hunterpw] map[name:B value:x]]\n doesn't match " + SET_ORDER, "The order in patch list:\n[masked]doesn't match " + SET_ORDER],
  ["병합 키 없음", "map: map[value:hunterpw] does not contain declared merge key: name", "map: [masked]does not contain declared merge key: name"],
  ["YAML 형 오류", "error unmarshaling: line 3: cannot unmarshal !!str `hunterpw` into int", "error unmarshaling: line 3: cannot unmarshal !!str `[masked]` into int"],
  ["JSON 형 오류", "json: cannot unmarshal number " + PIN + " into Go struct field EnvVar.value of type string", "json: cannot unmarshal number [masked] into Go struct field EnvVar.value of type string"],
  ["HTTP 훅", 'HTTP lifecycle hook (/s?k=hunterpw) for Container "web" in Pod "web-0" failed - error: Get "http://10.42.0.9:80/s?k=hunterpw x": EOF', 'HTTP lifecycle hook ([masked]) for Container "web" in Pod "web-0" failed - error: Get "http://10.42.0.9:80/s?[masked]": EOF'],
  ["닫는 글자가 든 exec 훅", 'Exec lifecycle hook ([sh -c x=(a[1]) && echo hunterpw]) for Container "web" in Pod "web-0" failed', 'Exec lifecycle hook ([masked]) for Container "web" in Pod "web-0" failed'],
  ["닫는 글자가 든 명령", "command 'sh -c a ': hunterpw' exited with 3: ", "command '[masked]' exited with 3: "],
  ["따옴표 없는 주소", "probe http://10.42.0.9/s?k=hunterpw: refused", "probe http://10.42.0.9/s?[masked] refused"],
  ["패치 적용 실패", 'error when applying patch:\n{"value":"hunterpw"}\nto:\nResource: "apps/v1, Resource=deployments"', 'error when applying patch:\n[masked]\nto:\nResource: "apps/v1, Resource=deployments"'],
  ["JSON 읽기 실패", 'ReadString: expects " or n, but found 7, error found in #10 byte of ...|,"value":73519284}|..., bigger context ...|"name":"hunterpw"|...', 'ReadString: expects " or n, but found 7, error found in #10 byte of [masked]'],
  ["잘린 훅", 'Exec lifecycle hook ([sh -c hunterpw]) for Cont', "Exec lifecycle hook ([masked]"],
];

test("redact: 이벤트처럼 원래 칸이 없는 메시지는 앞말 뒤의 값을 가리고, 닫는 표시가 없으면 끝까지 가린다", () => {
  for (const [label, message, expected] of ECHOED) {
    expect([label, messageOf(message)]).toEqual([label, expected]);
    expect([label, /hunterpw|73519284/.test(messageOf(message))]).toEqual([label, false]);
  }
  // 까닭을 읽는 데 쓰는 짧은 수와 이름은 남는다.
  for (const kept of ["spec.replicas: Invalid value: -1: must be greater than or equal to 0", "failed to get secret: web/web-env2: not found", "getty@tty1.service: Failed with result 'exit-code'"]) {
    expect(messageOf(kept)).toBe(kept);
  }
});

// 앞말을 모르는 글이라 같은 객체에서 가린 값을 찾아 지워야만 가려진다.
test("redact: 가린 칸의 값은 꼴이 바뀌어도 같은 객체의 다른 글에서 지운다", () => {
  const script = 'set -e\nsay "hi" \\ <x>\nlogin hunterpw';
  const forms: readonly (readonly [string, unknown, string])[] = [
    ["그대로", "correct horse hunterpw", "saw correct horse hunterpw here"],
    ["숫자", Number(PIN), "saw " + PIN + " here"],
    ["%q", script, "saw " + JSON.stringify(script) + " here"],
    ["JSON을 담은 %q", script, "saw " + JSON.stringify(JSON.stringify({ a: script })) + " here"],
    ["Go의 JSON", script, "saw " + JSON.stringify(script).replace("<", "\\u003c").replace(">", "\\u003e") + " here"],
    ["한 줄만", script, "saw login hunterpw here"],
    ["YAML의 값만", "db:\n  pin: hunterpw\n", "saw hunterpw here"],
    ["플래그의 값만", "run --pin hunterpw --fast", "saw hunterpw here"],
    ["아스키로만 적은 이형 선택자", "hunt\ufe0ferpw99", "saw hunt\\ufe0ferpw99 here"],
    ["서로게이트 짝으로 적은 이형 선택자", "hunt\u{e0100}erpw99", "saw hunt\\udb40\\udd00erpw99 here"],
    ["뒤가 잘린 긴 값", "x1".repeat(60) + "hunterpw", "saw " + "x1".repeat(60) + "hunt"],
  ];
  for (const [label, value, message] of forms) {
    const pod = { status: { conditions: [{ message }] }, spec: { containers: [{ name: "web", env: [{ name: "A", value }] }] } };
    const out = (redact(pod, "Pod").value as typeof pod).status.conditions[0]!.message;
    expect([label, /hunt|73519284|x1x1|say/.test(out), out.startsWith("saw ")]).toEqual([label, false, true]);
  }
  for (const hidden of [{ metadata: { annotations: { note: "hunterpw" } } }, { command: ["run", "hunterpw"] }, { httpGet: { path: "/s?k=hunterpw" } }, { repoURL: "https://bot:hunterpw@git.example.com/x" }, { source: { helm: { parameters: [{ name: "a", value: "hunterpw" }] } } }]) {
    expect([hidden, (redact({ message: "saw hunterpw", x: hidden }, "Application").value as { message: string }).message]).toEqual([hidden, "saw [masked]"]);
  }
});

test("redact: 짧은 값, 메시지의 고정 낱말, 답에 보이는 이름과 포트는 메시지에서 지우지 않는다", () => {
  const container = { name: "web-api", image: "ghcr.io/example/web:v1.2.3", ports: [{ containerPort: 8080 }], env: ["web", "true", "start", "web-api", "8080", "v1.2.3", "form"].map((value, i) => ({ name: "E" + i, value })) };
  const message = 'Back-off restarting failed container web-api: failed to start "web": dial tcp 10.42.0.9:8080, image v1.2.3, true, no information';
  expect((redact({ spec: { containers: [container] }, status: { message } }, "Pod").value as { status: object }).status).toEqual({ message });
});

test("redact: 리뷰가 찾은 Application의 --set 값은 파라미터와 메시지에서 모두 가려진다", () => {
  const out = shown({
    spec: { source: { helm: { parameters: [{ name: "pw", value: "correct horse hunterpw" }] } } },
    status: { conditions: [{ type: "ComparisonError", message: "Failed to load target state: `helm template . --name-template web --set pw=correct horse hunterpw --include-crds` failed exit status 1: Error: chart not found" }] },
  }, "Application");
  expect(/horse|hunterpw/.test(out)).toBe(false);
  expect(out.includes("--include-crds` failed exit status 1: Error: chart not found")).toBe(true);
});

// 칸마다 다른 값을 심는다. 같은 값이면 한 칸만 가려져도 나머지가 되풀이로 지워져, 어느 이름을 놓쳤는지 드러나지 않는다.
test("redact: 앱과 CRD가 정한 비밀 이름의 칸을 가리고, Secret의 이름을 적는 칸은 남긴다", () => {
  const names = ["app.jwt_secret", "db_password", "client-secret", "DB_PASSWORD", "client_secret", "api_key", "access-key", "SMTP_PASS", "DB_PASSWORD_PROD", "SECRET_KEY_BASE"];
  const out = shown({
    spec: {
      postgresql: { parameters: { max_connections: "100" } },
      plugins: [{ name: "p", parameters: Object.fromEntries(names.map((name, i) => [name, plain(`named-${i}-end`)])) }],
      firstSeen: { password: [plain("mixed"), { value: plain("inner"), keep: "seen" }] },
      certificates: { serverTLSSecret: "db-tls", serverCASecret: "db-ca" },
      data: [{ secretKey: "PIN", remoteRef: { key: "/web/PIN" } }],
      auth: { apiTokenSecretRef: { name: "dns", key: "api-token" }, tokenSecretName: "tok" },
    },
  }, "Cluster");
  expect(out.match(/plainfake-[a-z0-9-]+/g)).toBe(null);
  for (const kept of ['"max_connections":"100"', '"keep":"seen"', '"serverTLSSecret":"db-tls"', '"serverCASecret":"db-ca"', '"secretKey":"PIN"', '"key":"/web/PIN"', '"key":"api-token"', '"tokenSecretName":"tok"']) {
    expect([kept, out.includes(kept)]).toEqual([kept, true]);
  }
});

test("redact: 드물게 값이 드는 자리(발급 주소, 경로의 질의, rewrite 템플릿, 태그 조건, 백업 출력)를 가린다", () => {
  const url = (label: string) => `https://acme.example.com/authz/${plain(label)}`;
  const cases: readonly (readonly [string, object, readonly string[]])[] = [
    ["Challenge", { spec: { url: url("a"), authorizationURL: url("b"), dnsName: "web.example.com" }, status: { reason: "failed: " + url("a") } }, ["web.example.com", '"reason":"failed: [masked]"']],
    ["Order", { status: { url: url("c"), finalizeURL: url("d"), authorizations: [{ url: url("e"), identifier: "web.example.com" }] } }, ["web.example.com"]],
    ["Ingress", { spec: { rules: [{ http: { paths: [{ path: `/a?k=${plain("query")}` }, { path: "/api/?(.*)" }] } }] } }, ['"path":"/a?[masked]"', '"path":"/api/?(.*)"']],
    ["ExternalSecret", { spec: { dataFrom: [{ rewrite: [{ transform: { template: plain("rewrite") } }], find: { path: "/web", tags: { team: plain("tag") } } }] } }, ['"path":"/web"', '"team":"[masked]"']],
    ["Backup", { status: { commandOutput: plain("output"), commandError: "exit status 1" } }, ["exit status 1"]],
  ];
  for (const [kind, object, kept] of cases) {
    const out = shown(object, kind);
    expect([kind, out.match(/plainfake-[a-z]+/g)]).toEqual([kind, null]);
    for (const text of kept) expect([kind, text, out.includes(text)]).toEqual([kind, text, true]);
  }
});

// 가림은 동기로 돌아 그동안 준비 확인도 답하지 못한다. 제곱으로 늘면 이 크기에서 몇십 초가 걸린다.
test("redact: 같은 표시가 되는 키와 되풀이하는 값이 많아도 시간이 제곱으로 늘지 않는다", () => {
  const address = (i: number) => [100, 64, i >> 8, i & 255].join(".") + "/x";
  const many = 32_000;
  const inputs: readonly (readonly [string, object])[] = [
    ["같은 표시의 키", { annotations: Object.fromEntries(Array.from({ length: many }, (_, i) => [address(i), "v"])) }],
    ["값과 글이 많음", { env: Array.from({ length: many }, (_, i) => ({ name: "E", value: "value-" + i })), message: "value-1 ".repeat(many) }],
    ["머리가 같은 값", { env: Array.from({ length: many }, (_, i) => ({ name: "E", value: "aaaaaaa" + i })), message: "a".repeat(200_000) }],
    ["긴 값의 앞머리", { env: Array.from({ length: 60 }, (_, i) => ({ name: "E", value: "a".repeat(10_000) + i })), message: "a".repeat(200_000) }],
    ...["\\", '"', 'command "', "command '", 'exec: "', "Invalid value: ", "Invalid value: x\\", "--set ", "--set a", "http://a", '"https://a?', "The order in patch list:", "Exec lifecycle hook (", "map: map[", "expected a, got "].map((unit) => [unit, { message: unit.repeat(Math.ceil(400_000 / unit.length)) }] as const),
  ];
  for (const [label, input] of inputs) {
    expect(fastest(1_000, () => redact(input, "Pod")), label).toBeLessThan(1_000);
  }
}, 60_000);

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

// 앱이 쓴 글 하나에서 이름을 아는 검사와 값을 아는 검사가 서로의 단서를 지우지 않는가. 칸마다 다른 값을 쓴다.
test("redact: 되풀이 가림과 비밀 검사가 같은 원문을 본다: 한쪽이 지운 이름이나 값이 다른 쪽의 단서여도 남지 않는다", () => {
  const cases: readonly (readonly [string, object, string, string])[] = [
    // args의 --token이 되풀이라 지워지면, 이름을 잃은 실제 값이 남는다. 값은 Secret에서 와 객체 안에 없다.
    ["인자 이름", { args: ["--token", "$(TOKEN)"] }, `argv: --token ${plain("argv")}`, "argv: [masked] [masked:assignment]"],
    ["env 이름", { args: ["DB_PASSWORD"] }, `env DB_PASSWORD=${plain("env")} set`, "env [masked]=[masked:assignment] set"],
    // 주소의 자격이 먼저 가려지면, 값 전체와 견줄 수 없어 뒷말이 남는다.
    ["주소 뒤의 말", { env: [{ name: "DSN", value: `postgres://app:${plain("dsn")}@db horse battery` }] }, `dsn postgres://app:${plain("dsn")}@db horse battery failed`, "dsn [masked] failed"],
  ];
  for (const [label, container, message, expected] of cases) {
    const pod = { spec: { containers: [{ name: "web", ...container }] }, status: { containerStatuses: [{ state: { terminated: { exitCode: 1, message } } }] } };
    const out = redact(pod, "Pod").value as typeof pod;
    expect([label, out.status.containerStatuses[0]!.state.terminated.message]).toEqual([label, expected]);
  }
});

test("redact: 배열에서 앞 원소가 이름인 값은 그 이름이 되풀이로 지워져도, 다른 글에 되풀이돼도 남지 않는다", () => {
  const terminated = (container: object, message: string) => ({ spec: { containers: [{ name: "web", ...container }] }, status: { containerStatuses: [{ state: { terminated: { exitCode: 1, message } } }] } });
  const cases: readonly (readonly [string, object, unknown, unknown])[] = [
    ["옵션", { args: ["--token", "$(TOKEN)"] }, { code: "ENOENT", spawnargs: ["--token", plain("a"), "--port", "80"] }, { code: "ENOENT", spawnargs: ["[masked]", "[masked]", "--port", "80"] }],
    ["색을 입힌 옵션", { args: ["--token"] }, { argv: ["\u001b[32m--token\u001b[39m", plain("b")] }, { argv: ["[masked]", "[masked]"] }],
    ["머리글", { env: [{ name: "AUTH_HEADER", value: "X-Api-Key" }] }, { rawHeaders: ["Host", "web", "X-Api-Key", plain("c1")] }, { rawHeaders: ["Host", "web", "[masked]", "[masked]"] }],
    ["되풀이", {}, { argv: ["--token", plain("d")], error: `rejected ${plain("d")}` }, { argv: ["--token", "[masked]"], error: "rejected [masked]" }],
    ["글이 아닌 원소", { args: ["--token"] }, { argv: [1, null, ["x"], "--token", plain("e"), 2] }, { argv: [1, null, ["x"], "[masked]", "[masked]", 2] }],
    ["값 없는 옵션", {}, { argv: ["--token", "--port", "80"], names: ["X-Api-Key", "Accept"] }, { argv: ["--token", "--port", "80"], names: ["X-Api-Key", "Accept"] }],
  ];
  for (const [label, container, body, expected] of cases) {
    const pod = terminated(container, JSON.stringify(body));
    const out = redact(pod, "Pod").value as typeof pod;
    expect([label, JSON.parse(out.status.containerStatuses[0]!.state.terminated.message)]).toEqual([label, expected]);
  }
  // JSON 글이 아니라 객체의 칸인 배열(처음 보는 CRD, 로그의 칸)도 같다.
  expect(redact({ spec: { extraArgs: ["--token", plain("f"), "--fast"] } }, "Cluster").value).toEqual({ spec: { extraArgs: ["--token", "[masked]", "--fast"] } });
});

const colored = (text: string) => `\u001b[31m${text}\u001b[0m`;
test("redact: 글 전체가 JSON이면 어느 칸에 어떤 꼴로 담겨도 풀어서 같은 규칙으로 가린다", () => {
  const wraps: readonly (readonly [string, (json: string) => string])[] = [
    ["그대로", (json) => json],
    ["밖의 색", colored],
    ["글자로 적힌 색", (json) => `\\u001b[31m${json}\\u001b[0m`],
    ["폭 없는 글자", (json) => `\u200b${json}\ufeff`],
    ["안의 색", (json) => json.replace("DB_PASSWORD", colored("DB_PASSWORD").replaceAll("\u001b", "\\u001b"))],
    ["글자로 감쌈", (json) => JSON.stringify(json)],
    ["보이는 칸에 겹침", (json) => JSON.stringify({ status: json })],
    ["보이는 칸에 두 번 겹침", (json) => JSON.stringify({ state: colored(JSON.stringify({ host: json })) })],
  ];
  const places: readonly (readonly [string, string, (text: string) => object])[] = [
    ["종료 메시지", "Pod", (message) => ({ status: { containerStatuses: [{ state: { terminated: { message } } }] } })],
    ["이벤트", "Event", (note) => ({ note })],
    ["조건", "Application", (message) => ({ status: { conditions: [{ type: "A", message }] } })],
    ["보이는 칸", "Pod", (phase) => ({ status: { phase } })],
    ["처음 보는 칸", "Cluster", (text) => ({ spec: { firstSeen: [text] } })],
    ["로그", "Signal", (_msg) => ({ _msg })],
    ["로그의 보이는 칸", "Signal", (status) => ({ status })],
  ];
  let n = 0;
  for (const [place, kind, object] of places) {
    for (const [wrap, wrapped] of wraps) {
      n += 1;
      const json = JSON.stringify({ env: [{ name: "DB_PASSWORD", value: plain(`json-${n}`) }], secretKey: plain(`key-${n}`), attributes: [{ key: "api_token", value: plain(`pair-${n}`) }], msg: "fine" });
      const out = shown(object(wrapped(json)), kind);
      expect([place, wrap, out.match(/plainfake-[a-z]+/g), out.includes("fine")]).toEqual([place, wrap, null, true]);
    }
  }
  // 가릴 것이 없으면 띄어쓰기까지 그대로이고, 너무 깊은 글은 그 칸만 막는다.
  const kept = { note: '{ "a": 1.50, "msg": "fine" }', reason: "BackOff" };
  expect(redact(kept, "Event")).toMatchObject({ value: kept, fields: 0 });
  expect(redact({ note: "[".repeat(100) + "]".repeat(100), reason: "BackOff" }, "Event").value).toEqual({ note: "[masked:blocked]", reason: "BackOff" });
});

// 한 자리에서 가리는 이름이 다른 자리에서 새면 두 자리의 표가 갈린 것이다. 값은 자리마다 다르다.
test("redact: 비밀을 뜻하는 이름은 칸, 이름·값 쌍, 글 속의 이름=값에서 똑같이 가린다", () => {
  const names = [
    "DB_PWD", "SMTP_PASS", "db.password", "client-secret", "secretKey", "accessKeyId", "API_TOKEN_PROD", "SECRET_KEY_BASE", "PASSWORD_MAIN", "TOKEN2", "passphraseCommand", "api.key",
    "x-auth", "X-Auth", "x_auth", "http.request.header.x-auth", "request_x_hub_session", "Private-Token", "cf-access-jwt-assertion", "x-amz-security-token",
    "primaryauth", "masterauth", "requirepass", "REDISCLI_AUTH", "secretValue", "Cookie", "request_Cookie", "http.request.header.set-cookie", "Authorization", "session_id", "connect.sid", "cookies.sid",
  ];
  names.forEach((name, i) => {
    const forms: readonly (readonly [string, object])[] = [
      ["칸", { [name]: plain(`field-${i}`) }],
      ["쌍", { _msg: JSON.stringify({ options: [{ name, value: plain(`pair-${i}`) }] }) }],
      ["이름=값", { _msg: `got ${name}=a=${plain(`assigned-${i}`)}` }],
      ["머리글", { _msg: `${name}: a=${plain(`header-${i}`)}` }],
    ];
    for (const [form, row] of forms) expect([name, form, shown(row, "Signal").match(/plainfake-[a-z]+/g)]).toEqual([name, form, null]);
  });
  for (const name of ["secret_name", "token_type", "passwordFile", "bypass", "compass", "keyboard", "monkey", "author", "x-request-id", "session", "namespace"]) {
    const row = { [name]: "seen-value", _msg: `got ${name}=seen-text` };
    expect([name, redact(row, "Signal").value]).toEqual([name, row]);
  }
});

test("redact: Secret의 이름이나 키 이름을 적는 칸은 그 뜻으로 쓰는 자리에서만 남긴다", () => {
  const kept = { spec: { data: [{ secretKey: "DB_PASSWORD", remoteRef: { key: "/web/DB" } }, { secretKey: "PIN", sourceRef: { generatorRef: { name: "g" } } }] } };
  expect(redact(kept, "ExternalSecret")).toMatchObject({ value: kept, fields: 0 });
  const certificates = { spec: { certificates: { serverTLSSecret: "db-tls", clientCASecret: "db-ca" } } };
  expect(redact(certificates, "Cluster")).toMatchObject({ value: certificates, fields: 0 });
  for (const [kind, object] of [
    ["Signal", { secretKey: plain("log") }],
    ["Signal", { serverTLSSecret: plain("log-tls") }],
    ["Signal", { _msg: JSON.stringify({ secretKey: plain("json"), remoteRef: {}, certificates: { serverTLSSecret: plain("json-tls") } }) }],
    ["Event", { note: JSON.stringify({ secretKey: plain("note"), remoteRef: {} }) }],
    ["Cluster", { spec: { s3: { secretKey: plain("s3") }, existingSecret: plain("existing"), pullSecret: plain("pull") } }],
  ] as const) expect([kind, object, shown(object, kind).match(/plainfake-[a-z0-9-]+/g)]).toEqual([kind, object, null]);
});
