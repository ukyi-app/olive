// 클러스터 전체 목록의 요약: 뺀 것을 알리고, 고장을 가리는 칸을 남기고, 좁혀 물은 답은 건드리지 않고, 자를 때는 이상한 것부터 싣는다.
import { expect, test } from "bun:test";
import { type BriefPath, briefOf, onlyRead } from "../../src/diagnosis/list-brief.ts";
import { buildQuery, toMaterial } from "../../src/diagnosis/relay-routes.ts";
import { createFactsView } from "../../src/observation/facts.ts";
import { redact } from "../../src/observation/redact.ts";

const PODS = "/api/v1/pods";
const AT = "2026-01-02T03:04:05Z";
const CURSOR = "0f8fad5b-d9cb-469f-a165-70867728950e";

const up = (name: string, more: object = {}) => ({ name, ready: true, restartCount: 0, state: { running: { startedAt: AT } }, lastState: {}, image: "registry.example.com/web:v1.0.0", ...more });
const pod = (name: string, status: object = {}, metadata: object = {}) => ({
  metadata: { name, namespace: "web", creationTimestamp: AT, annotations: { note: "x" }, ...metadata },
  spec: { containers: [{ name: "app", image: "registry.example.com/web:v1.0.0", env: [{ name: "A", value: "b" }] }] },
  status: { phase: "Running", conditions: [{ type: "Ready", status: "True", lastTransitionTime: AT }], containerStatuses: [up("app")], ...status },
});

const READY = { type: "Ready", status: "True" };
// 컨테이너를 모두 다시 띄우는 규칙이 있는 파드에 늘 붙는 조건.
const restarting = (status: string) => ({ type: "AllContainersRestarting", status });

// 끝까지 돈 멀쩡한 파드의 상태.
const ENDED = {
  phase: "Succeeded",
  containerStatuses: [up("app", { ready: false, state: { terminated: { exitCode: 0, reason: "Completed" } } })],
  conditions: ["PodReadyToStartContainers", "Ready", "ContainersReady"].map((type) => ({ type, status: "False", reason: "PodCompleted" })),
};

// 운영의 중계처럼 아는 칸만 남긴 답을 만들어, 모델의 부름이 지나는 길 그대로 줄인다.
function ask(args: Readonly<Record<string, string>>, kind: string, items: readonly object[], { maxBytes = 48 * 1024, metadata = {}, ...more }: { readonly maxBytes?: number; readonly metadata?: object; readonly [key: string]: unknown } = {}) {
  const facts = createFactsView(redact, "kubernetes");
  const kept = items.map((item) => facts.mask(item, kind).value);
  const body = { ok: true, complete: true, truncated: null, continue: null, masked: { fields: 0, findings: {} }, withheld: facts.withheldIn(kept), ...more, object: { apiVersion: "v1", kind: `${kind}List`, metadata, items: kept } };
  const built = buildQuery("kube_get", args);
  if (!built.ok) throw new Error(built.problem);
  const text = JSON.stringify(body);
  const made = toMaterial({ body, text }, built.query, maxBytes);
  if (!made.ok) throw new Error(made.code);
  // 중계가 요약이 읽는 칸만 남겨 보내도 모델이 받는 글은 같다.
  const { brief } = built.query;
  if (brief !== null) {
    const small = { ...body, object: { ...body.object, items: items.map((item) => facts.mask(onlyRead(brief, item), kind, item).value) } };
    expect(toMaterial({ body: small, text: JSON.stringify(small) }, built.query, maxBytes)).toEqual(made);
  }
  return { sent: text, material: made.material, answer: JSON.parse(made.material.text) };
}

test("요약은 뺀 칸이 있을 수 있다는 것, 전체 개수, 더 보는 법을 답의 맨 앞에 적고, 중계가 온전하다고 한 답에서만 전체의 수를 단정한다", () => {
  const items = [pod("web-0"), pod("web-1")];
  const { answer, material } = ask({ path: PODS }, "Pod", items);
  expect(Object.keys(answer)[0]).toBe("brief");
  expect(answer.object.items).toEqual(["web-0", "web-1"].map((name) => ({ namespace: "web", name, phase: "Running", ready: "1/1", restarts: 0 })));
  for (const part of ["요약이다", "여기 없는 칸은 요약에서 뺐을 수 있으니 없다고 읽지 않는다", "모두 2개이고 이 답에는 2개가 있다", "네임스페이스나 이름을 붙이거나 pick을 준다"]) expect(answer.brief).toContain(part);
  expect(answer.brief).not.toContain("보지 못한 것이다");
  // 항목이 다 왔으면 잘린 답이 아니고, 줄인 모드의 표시도 남는다.
  expect([material.partial, material.withheld, answer.withheld.texts > 0]).toEqual([false, true, true]);

  const count = (args: object, more: object) => ask({ path: PODS, ...args }, "Pod", items, { complete: false, ...more }).answer.brief.split(". ").slice(3, 5);
  const unseen = "싣지 않은 항목은 보지 못한 것이다";
  const cut = { truncated: { reason: "page_bytes", shown: 2, received: 7 } };
  // 중계는 자기가 자른 쪽의 커서를 버리고 API 서버는 남은 수를 늘 적지는 않는다. 뒤에 더 있는지 알 수 없어도 받은 수는 아랫값이다.
  for (const args of [{}, { limit: "7" }, { labelSelector: "app=web" }]) expect(count(args, cut)).toEqual(["전체는 적어도 7개이고 이 답에는 2개가 있다", unseen]);
  expect(count({}, { continue: CURSOR })).toEqual(["전체는 적어도 2개이고 이 답에는 2개가 있다", unseen]);
  expect(count({}, { continue: CURSOR, metadata: { remainingItemCount: 30 } })).toEqual(["전체는 약 32개이고 이 답에는 2개가 있다", unseen]);
  // 중계가 자른 쪽 뒤에 다음 쪽도 있으면, 자르기 전에 받은 수에 더한다.
  expect(count({ limit: "7" }, { ...cut, metadata: { remainingItemCount: 1 } })).toEqual(["전체는 약 8개이고 이 답에는 2개가 있다", unseen]);
  expect(count({ continue: CURSOR }, cut)).toEqual(["이 쪽부터 끝까지 적어도 7개이고 이 답에는 2개가 있다", unseen]);
  expect(ask({ path: PODS, continue: CURSOR }, "Pod", items).answer.brief).toContain("이 쪽부터 끝까지 2개이고");
  expect(ask({ path: PODS, labelSelector: "app=web" }, "Pod", items).answer.brief).toContain("모두 2개이고");
  expect(ask({ path: PODS }, "Pod", []).answer.brief).toBeUndefined();
});

test("요약에는 고장을 가르는 칸이 남고, 중계가 숨긴 글의 표시도 그 자리에 남는다", () => {
  const ended = { terminated: { exitCode: 137, reason: "OOMKilled", startedAt: AT, finishedAt: AT } };
  const crash = { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s" } };
  const pull = { waiting: { reason: "ImagePullBackOff", message: "Back-off pulling" } };
  const pods = [
    pod("web-0", { containerStatuses: [up("app", { ready: false, restartCount: 7, state: crash, lastState: ended }), up("side")] }),
    pod("web-1", { phase: "Pending", containerStatuses: undefined, initContainerStatuses: [up("init", { ready: false, state: pull })], conditions: [{ type: "PodScheduled", status: "True" }, { type: "Initialized", status: "False", reason: "ContainersNotInitialized", message: "x" }] }),
  ];
  const hidden = { message: "[withheld]" };
  expect(ask({ path: PODS }, "Pod", pods).answer.object.items).toEqual([
    {
      namespace: "web", name: "web-0", phase: "Running", ready: "1/2", restarts: 7, creationTimestamp: AT, ownerReferences: [], conditions: [], initContainerStatuses: [],
      containerStatuses: [{ name: "app", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff", ...hidden } }, lastState: ended }, { name: "side", ready: true, restartCount: 0, state: { running: { startedAt: AT } }, lastState: {} }],
    },
    {
      namespace: "web", name: "web-1", phase: "Pending", ready: "0/1", restarts: 0, creationTimestamp: AT, ownerReferences: [], containerStatuses: [],
      conditions: [{ type: "Initialized", status: "False", reason: "ContainersNotInitialized", ...hidden }],
      initContainerStatuses: [{ name: "init", ready: false, restartCount: 0, state: { waiting: { reason: "ImagePullBackOff", ...hidden } }, lastState: {} }],
    },
  ]);

  const metadata = { name: "web", namespace: "web", generation: 2 };
  // API 서버는 준비된 수가 0이면 적지 않는다.
  const deployment = { metadata, spec: { replicas: 2 }, status: { observedGeneration: 2, replicas: 2, updatedReplicas: 2, unavailableReplicas: 2, conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable" }] } };
  expect(ask({ path: "/apis/apps/v1/deployments" }, "Deployment", [deployment]).answer.object.items[0]).toMatchObject({ namespace: "web", name: "web", desired: 2, ready: 0, availableReplicas: 0, conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable" }] });
  const daemon = { metadata, spec: {}, status: { observedGeneration: 2, desiredNumberScheduled: 3, currentNumberScheduled: 3, updatedNumberScheduled: 3, numberReady: 3, numberAvailable: 3, numberMisscheduled: 0 } };
  expect(ask({ path: "/apis/apps/v1/daemonsets" }, "DaemonSet", [daemon]).answer.object.items).toEqual([{ namespace: "web", name: "web", desired: 3, ready: 3 }]);

  const app = { metadata, status: { sync: { status: "OutOfSync", revision: "0a".repeat(20) }, health: { status: "Degraded" }, operationState: { phase: "Failed", message: "x", finishedAt: AT } } };
  expect(ask({ path: "/apis/argoproj.io/v1alpha1/applications" }, "Application", [app]).answer.object.items[0]).toMatchObject({ namespace: "web", name: "web", sync: "OutOfSync", health: "Degraded", operationState: { phase: "Failed", ...hidden, finishedAt: AT } });

  // 다른 칸은 모두 멀쩡하다.
  const first = (path: string, kind: string, item: object) => ask({ path }, kind, [item]).answer.object.items[0];
  expect(first("/apis/apps/v1/daemonsets", "DaemonSet", { ...daemon, status: { ...daemon.status, numberMisscheduled: 1 } })).toMatchObject({ numberMisscheduled: 1 });
  const synced = { sync: { status: "Synced" }, health: { status: "Healthy" } };
  expect(first("/apis/argoproj.io/v1alpha1/applications", "Application", { ...app, status: { ...app.status, ...synced } })).toMatchObject({ operationState: { phase: "Failed", ...hidden } });
  expect(first("/apis/argoproj.io/v1alpha1/applications", "Application", { ...app, status: { ...synced, operationState: { phase: "Succeeded" } } })).toEqual({ namespace: "web", name: "web", sync: "Synced", health: "Healthy" });
  // 종료 중인 파드는 StatefulSet에서는 준비된 수에 들고 갱신된 수에서 빠지며, Deployment와 ReplicaSet에서는 따로만 센다.
  const stateful = { metadata, spec: { replicas: 3 }, status: { observedGeneration: 2, replicas: 3, readyReplicas: 3, availableReplicas: 3, updatedReplicas: 3, currentReplicas: 3, currentRevision: "web-abc", updateRevision: "web-abc" } };
  expect(first("/apis/apps/v1/statefulsets", "StatefulSet", stateful)).toEqual({ namespace: "web", name: "web", desired: 3, ready: 3 });
  expect(first("/apis/apps/v1/statefulsets", "StatefulSet", { ...stateful, status: { ...stateful.status, updatedReplicas: 2, currentReplicas: 2 } })).toMatchObject({ ready: 3, updatedReplicas: 2 });
  // API 서버는 0인 갱신 수를 적지 않는다.
  const { updatedReplicas: _updated, currentReplicas: _current, ...stopping } = { ...stateful.status, replicas: 1, readyReplicas: 1, availableReplicas: 1 };
  expect(first("/apis/apps/v1/statefulsets", "StatefulSet", { ...stateful, spec: { replicas: 1 }, status: stopping })).toMatchObject({ ready: 1, updatedReplicas: 0 });
  const rolled = { metadata, spec: { replicas: 2 }, status: { observedGeneration: 2, replicas: 2, updatedReplicas: 2, readyReplicas: 2, availableReplicas: 2 } };
  const old = { metadata, spec: { replicas: 0 }, status: { observedGeneration: 2, replicas: 0 } };
  for (const [path, kind, item, counts] of [["/apis/apps/v1/deployments", "Deployment", rolled, { desired: 2, ready: 2 }], ["/apis/apps/v1/replicasets", "ReplicaSet", old, { desired: 0, ready: 0 }]] as const) {
    const at = (terminatingReplicas: number) => first(path, kind, { ...item, status: { ...item.status, terminatingReplicas } });
    expect([kind, first(path, kind, item), at(0)]).toEqual([kind, { namespace: "web", name: "web", ...counts }, { namespace: "web", name: "web", ...counts }]);
    expect(at(1)).toMatchObject({ ...counts, terminatingReplicas: 1 });
  }
  const debugged = { ephemeralContainerStatuses: [{ name: "debug", ready: false, restartCount: 0, state: ended, lastState: {} }] };
  expect(first(PODS, "Pod", pod("web-0", debugged))).toMatchObject(debugged);
  // 이름이 가려진 조건도 완료 때 흔한 조건으로 보지 않는다.
  const gate = { type: "gate1", status: "False", reason: "ProbeFailed" };
  expect(first(PODS, "Pod", pod("gated", { ...ENDED, conditions: [...ENDED.conditions, gate] })).conditions).toContainEqual({ ...gate, type: "[withheld]" });

  const event = { metadata, involvedObject: { kind: "Pod", name: "web-0", namespace: "web", fieldPath: "spec.containers{app}" }, type: "Warning", reason: "BackOff", message: "x", count: 41, firstTimestamp: AT, lastTimestamp: "2026-01-02T04:00:00Z" };
  expect(ask({ path: "/api/v1/events" }, "Event", [event]).answer.object.items).toEqual([
    { namespace: "web", type: "Warning", reason: "BackOff", object: "Pod/web-0", count: 41, lastTimestamp: "2026-01-02T04:00:00Z", firstTimestamp: AT, fieldPath: "spec.containers{app}", ...hidden },
  ]);
  // 새 형식은 본문을 note에 적는다.
  const failedJob = { metadata, regarding: { kind: "CronJob", namespace: "web", name: "web" }, type: "Normal", reason: "SawCompletedJob", note: "Saw completed job: web-1, condition: Failed" };
  expect(first("/apis/events.k8s.io/v1/events", "Event", failedJob)).toMatchObject({ object: "CronJob/web", ...hidden });
});

test("이벤트의 횟수와 마지막 때는 모르면 null이고, 만든 때나 처음 때로 채우지 않는다", () => {
  const LATER = "2026-01-02T04:00:00Z";
  const seen = (more: object) => {
    const event = { metadata: { name: "web", namespace: "web", creationTimestamp: AT }, regarding: { kind: "Pod", name: "web-0" }, type: "Normal", reason: "Pulled", note: "x", eventTime: null, ...more };
    const { count, lastTimestamp } = ask({ path: "/apis/events.k8s.io/v1/events" }, "Event", [event]).answer.object.items[0];
    return [count, lastTimestamp];
  };
  expect(seen({ eventTime: AT })).toEqual([1, AT]);
  expect(seen({ eventTime: AT, series: { count: 5, lastObservedTime: LATER } })).toEqual([5, LATER]);
  // 옛 형식을 이 경로로 읽으면 횟수와 때가 deprecated 칸에만 있고, 줄인 모드의 중계는 그 칸을 뺀다.
  expect(seen({ deprecatedCount: 9, deprecatedFirstTimestamp: AT, deprecatedLastTimestamp: LATER })).toEqual([null, null]);
});

test("네임스페이스나 이름을 붙인 답은 글자까지 그대로이고, pick을 준 전체 목록은 고른 칸만 준다. 셀렉터만 붙인 전체 목록은 요약한다", () => {
  const items = [pod("web-0"), pod("web-1")];
  for (const path of ["/api/v1/namespaces/web/pods", "/api/v1/namespaces/web/pods/web-0", "/api/v1/services"]) {
    const { sent, material } = ask({ path }, "Pod", items);
    expect([path, material.text]).toEqual([path, sent]);
  }
  const picked = ask({ path: PODS, pick: "metadata.name,spec.containers.name" }, "Pod", items).answer;
  expect([picked.brief, picked.object.items]).toEqual([undefined, ["web-0", "web-1"].map((name) => ({ "metadata.name": name, "spec.containers.name": ["app"] }))]);
  for (const [key, value] of [["labelSelector", "app=web"], ["fieldSelector", "status.phase!=Succeeded"]] as const) expect(ask({ path: PODS, [key]: value }, "Pod", items).answer.brief).toStartWith("요약이다");
});

test("자리가 모자라면 이상하거나 애매한 항목, 다시 뜬 적만 있는 항목의 차례로 앞에 두고 자르고, 다 들어가면 받은 차례와 커서를 그대로 둔다", () => {
  // 어느 하나도 분명한 고장은 아니거나, 다른 칸은 멀쩡해 보인다.
  const unsure = {
    unready: pod("unready", { containerStatuses: [up("app", { ready: false })] }),
    restarted: pod("restarted", { containerStatuses: [up("app", { restartCount: 1 })] }),
    "ended-before": pod("ended-before", { containerStatuses: [up("app", { lastState: { terminated: { exitCode: 0, reason: "Completed" } } })] }),
    "init-restarted": pod("init-restarted", { initContainerStatuses: [up("init", { restartCount: 2, state: { terminated: { exitCode: 0, reason: "Completed" } } })] }),
    deleting: pod("deleting", {}, { deletionTimestamp: AT }),
    "other-condition": pod("other-condition", { conditions: [READY, { type: "DisruptionTarget", status: "True" }] }),
    "missing-ready": pod("missing-ready", { conditions: [{ type: "PodScheduled", status: "True" }] }),
    "all-restarting": pod("all-restarting", { conditions: [READY, restarting("True")] }),
    "all-unknown": pod("all-unknown", { conditions: [READY, restarting("Unknown")] }),
    "all-hidden": pod("all-hidden", { conditions: [READY, restarting("two words")] }),
    "no-phase": pod("no-phase", { phase: "two words" }),
    "ended-oom": pod("ended-oom", { phase: "Succeeded", containerStatuses: [up("app", { ready: false, state: { terminated: { exitCode: 0, reason: "OOMKilled" } } })] }),
    "init-oom": pod("init-oom", { initContainerStatuses: [up("init", { state: { terminated: { exitCode: 0, reason: "OOMKilled" } } })] }),
    disrupted: pod("disrupted", { ...ENDED, conditions: [...ENDED.conditions, { type: "DisruptionTarget", status: "True", reason: "TerminationByKubelet" }] }),
    "ended-with-reason": pod("ended-with-reason", { ...ENDED, reason: "Terminated" }),
    "running-with-reason": pod("running-with-reason", { reason: "NodeLost" }),
    debugged: pod("debugged", { ephemeralContainerStatuses: [{ name: "debug", ready: false, restartCount: 0, state: { running: { startedAt: AT } }, lastState: {} }] }),
    evicted: pod("evicted", { phase: "Failed", reason: "Evicted", containerStatuses: undefined }),
  };
  // 지금은 멀쩡하고 다시 뜬 적만 있는 것은 지금 이상한 것의 뒤에 온다.
  const past = ["restarted", "ended-before", "init-restarted"];
  const bad = Object.keys(unsure).filter((name) => !past.includes(name));
  const names = [...bad, ...past];
  const fine = [...Array.from({ length: 80 }, (_, at) => pod(`fine-${at}`)), pod("done", ENDED), pod("ruled", { conditions: [READY, restarting("False")] }), pod("ruled-done", { ...ENDED, conditions: [...ENDED.conditions, restarting("False")] })];
  const items = [...fine, ...Object.values(unsure)];
  const paged = { complete: false, continue: CURSOR, metadata: { remainingItemCount: 5 } };
  const shownIn = (answer: { object: { items: { name: string }[] } }) => answer.object.items.map(({ name }) => name);

  const whole = ask({ path: PODS }, "Pod", items, paged);
  expect([shownIn(whole.answer), whole.material.next, whole.answer.continue]).toEqual([items.map(({ metadata }) => metadata.name), CURSOR, CURSOR]);

  const cut = ask({ path: PODS }, "Pod", items, { ...paged, maxBytes: 8_000 });
  const shown = shownIn(cut.answer);
  expect([Buffer.byteLength(cut.material.text) <= 8_000, shown.length > names.length, shown.length < items.length]).toEqual([true, true, true]);
  expect(shown).toEqual([...names, ...fine.map(({ metadata }) => metadata.name)].slice(0, shown.length));
  // 다 들어가면 자를 때의 안내 자리를 남기지 않는다: 그 크기가 상한과 같아도 그대로 나오고, 한 바이트 모자라면 자른다.
  const fits = Buffer.byteLength(whole.material.text);
  expect(ask({ path: PODS }, "Pod", items, { ...paged, maxBytes: fits }).material.text).toBe(whole.material.text);
  expect(ask({ path: PODS }, "Pod", items, { ...paged, maxBytes: fits - 1 }).answer.trimmed.shown).toBeLessThan(items.length);
  // 자르면서 늘어나는 안내 글까지 상한에 든다.
  for (let maxBytes = 2_000; maxBytes < fits; maxBytes += 397) expect([maxBytes, Buffer.byteLength(ask({ path: PODS }, "Pod", items, { maxBytes }).material.text) <= maxBytes]).toEqual([maxBytes, true]);
  // 차례를 바꾼 답에는 이어 읽을 값을 주지 않는다.
  expect([cut.material.partial, cut.material.next, cut.answer.continue, cut.answer.complete]).toEqual([true, null, null, false]);
  for (const part of [`전체는 약 ${items.length + 5}개이고 이 답에는 ${shown.length}개가 있다`, "싣지 않은 항목은 보지 못한 것이다", `지금 이상해 보이는 ${bad.length}개를 맨 앞에 두었고 그 가운데 ${bad.length}개를 실었다`, `다시 뜬 적만 있는 ${past.length}개는 그다음에 두었고 그 가운데 ${past.length}개를 실었다`]) expect(cut.answer.brief).toContain(part);

  // kubelet은 이미지를 받지 못해 물러난 것도, CronJob은 실패한 Job을 본 것도, 리더 선출은 자리를 잃은 것도 Normal로 적는다.
  const events = [["Pulled", "Normal"], ["Completed", "Normal"], ["BackOff", "Normal"], ["Killing", "Normal"], ["SawCompletedJob", "Normal"], ["LeaderElection", "Normal"], ["Failed", "Warning"]].map(([reason, type]) => ({ metadata: { name: "a", namespace: "web" }, involvedObject: { kind: "Pod", name: "web-0" }, type, reason, message: "x", count: 1, lastTimestamp: AT }));
  expect(ask({ path: "/api/v1/events" }, "Event", events).answer.object.items.map((one: { reason: string; message?: string }) => [one.reason, one.message])).toEqual([["Pulled", undefined], ["Completed", undefined], ...["BackOff", "Killing", "SawCompletedJob", "LeaderElection", "Failed"].map((reason) => [reason, "[withheld]"])]);
});

test("중계가 남기는 칸에는 요약이 읽는 칸이 모두 있다", () => {
  const metadata = { name: "web", namespace: "web", generation: 1 };
  const counts = { observedGeneration: 1, replicas: 1, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1 };
  const workload = { metadata, spec: { replicas: 1 }, status: counts };
  const daemon = { metadata, status: { observedGeneration: 1, desiredNumberScheduled: 1, currentNumberScheduled: 1, updatedNumberScheduled: 1, numberReady: 1, numberAvailable: 1 } };
  const app = { metadata, status: { sync: { status: "Synced" }, health: { status: "Healthy" }, operationState: { phase: "Succeeded" } } };
  const event = { type: "Normal", reason: "Pulled" };
  // 멀쩡한 것은 판정이 조건을 끝까지 읽게 하고, 빈 것은 까닭까지 읽게 한다.
  const fine: Readonly<Record<BriefPath, readonly object[]>> = {
    "/api/v1/pods": [pod("web-0"), pod("done", ENDED)],
    "/apis/apps/v1/deployments": [workload],
    "/apis/apps/v1/statefulsets": [workload],
    "/apis/apps/v1/daemonsets": [daemon],
    "/apis/apps/v1/replicasets": [workload],
    "/apis/argoproj.io/v1alpha1/applications": [app],
    "/api/v1/events": [event],
    "/apis/events.k8s.io/v1/events": [event],
  };
  const at = (item: unknown, path: string): any => path.split(".").reduce((value: any, key) => value?.[key], item);
  for (const [path, items] of Object.entries(fine) as [BriefPath, readonly object[]][]) {
    const built = buildQuery("kube_get", { path });
    expect(built.ok && built.query.url).toBe(`${path}?view=brief`);
    const asked = new Set<string>();
    const reading = (item: object) => briefOf(path, (where) => (asked.add(where), at(item, where)));
    expect([path, items.map((item) => reading(item).rank)]).toEqual([path, items.map(() => "fine")]);
    reading({});
    reading(pod("back", { containerStatuses: [up("app", { restartCount: 1 })] }));
    for (const where of asked) {
      const item = where.split(".").reduceRight<unknown>((value, key) => ({ [key]: value }), ["a", "b"]);
      const kept = at(onlyRead(path, item), where);
      // 수만 쓰는 배열은 속을 비워 보낸다.
      expect([path, where, kept]).toEqual([path, where, where === "spec.containers" ? [{}, {}] : ["a", "b"]]);
    }
  }
});

test("지금은 멀쩡하고 다시 뜬 적만 있는 파드는 다시 뜬 컨테이너의 횟수, 지금 뜬 때, 앞의 끝만 싣고, 애매하면 모두 싣는다", () => {
  const ENDED_AT = "2026-01-03T00:00:00Z";
  const end = { exitCode: 255, reason: "Unknown", finishedAt: ENDED_AT };
  const last = { terminated: { ...end, startedAt: AT, containerID: "containerd://0a" } };
  const again = { restartCount: 2, state: { running: { startedAt: ENDED_AT } } };
  const app = up("app", { ...again, lastState: { terminated: { ...last.terminated, message: "two words" } } });
  const init = up("init", { restartCount: 1, state: { terminated: { exitCode: 0, reason: "Completed", startedAt: ENDED_AT } }, lastState: last });
  const status = { containerStatuses: [app, up("sidecar")], initContainerStatuses: [init, up("calm", { state: { terminated: { exitCode: 0, reason: "Completed" } } })] };
  const only = (more: object = {}, metadata: object = {}) =>
    ask({ path: PODS }, "Pod", [pod("web-0", { ...status, ...more }, { ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-abc", uid: "0a", controller: true }], ...metadata })]).answer.object.items[0];
  // 지시문이 배포하며 다시 뜬 것을 가를 때 ReplicaSet을 찾는 자리다.
  const ownerReferences = [{ kind: "ReplicaSet", name: "web-abc" }];
  expect(only()).toEqual({
    namespace: "web", name: "web-0", phase: "Running", ready: "2/2", restarts: 3, creationTimestamp: AT, ownerReferences,
    containerStatuses: [{ name: "app", ready: true, ...again, lastState: { terminated: { ...end, message: "[withheld]" } } }],
    initContainerStatuses: [{ name: "init", ready: true, restartCount: 1, state: init.state, lastState: { terminated: end } }],
  });
  // 도는 init(사이드카)도 남는다.
  expect(only({ initContainerStatuses: [up("proxy", { ...again, lastState: last })] }).initContainerStatuses).toEqual([{ name: "proxy", ready: true, ...again, lastState: { terminated: end } }]);
  expect(only({ conditions: [READY, restarting("False")] })).toEqual(only());
  const unsure = {
    unready: [{ containerStatuses: [app, up("sidecar", { ready: false })] }],
    waiting: [{ containerStatuses: [{ ...app, state: { waiting: { reason: "CrashLoopBackOff" } } }] }],
    "init-failed": [{ initContainerStatuses: [{ ...init, state: { terminated: { exitCode: 1, reason: "Error" } } }] }],
    "unknown-count": [{ containerStatuses: [{ ...app, restartCount: undefined }] }],
    condition: [{ conditions: [READY, { type: "DisruptionTarget", status: "True" }] }],
    "missing-ready": [{ conditions: [{ type: "PodScheduled", status: "True" }] }],
    "all-restarting": [{ conditions: [READY, restarting("True")] }],
    "all-unknown": [{ conditions: [READY, restarting("Unknown")] }],
    "all-hidden": [{ conditions: [READY, restarting("two words")] }],
    reason: [{ reason: "NodeLost" }],
    message: [{ message: "two words" }],
    pending: [{ phase: "Pending" }],
    debugged: [{ ephemeralContainerStatuses: [up("debug")] }],
    deleting: [{}, { deletionTimestamp: AT }],
  };
  for (const [name, [more, metadata]] of Object.entries(unsure)) expect([name, only(more, metadata)]).toEqual([name, expect.objectContaining({ conditions: expect.any(Array), ownerReferences })]);
});

test("거의 모든 파드가 다시 뜬 큰 목록에서도 맨 끝의 지금 고장이 맨 앞에 실린다", () => {
  const back = ["app", "sidecar", "proxy"].map((name) => up(name, { restartCount: 1, lastState: { terminated: { exitCode: 255, reason: "Unknown", finishedAt: AT } } }));
  const broken = pod("zz-broken", { containerStatuses: [up("app", { ready: false, restartCount: 9, state: { waiting: { reason: "CrashLoopBackOff" } } })] });
  const { answer } = ask({ path: PODS }, "Pod", [pod("fine"), ...Array.from({ length: 90 }, (_, at) => pod(`back-${at}`, { containerStatuses: back })), broken]);
  const names = answer.object.items.map(({ name }: { name: string }) => name);
  expect(names).toEqual(["zz-broken", ...Array.from({ length: names.length - 1 }, (_, at) => `back-${at}`)]);
  expect(names.length).toBeLessThan(91);
  for (const part of ["지금 이상해 보이는 1개를 맨 앞에 두었고 그 가운데 1개를 실었다", `다시 뜬 적만 있는 90개는 그다음에 두었고 그 가운데 ${names.length - 1}개를 실었다`]) expect(answer.brief).toContain(part);

  // 지금 고장도 다 싣지 못하면 실은 수만 적는다.
  const some = ask({ path: PODS }, "Pod", Array.from({ length: 20 }, (_, at) => ({ ...broken, metadata: { ...broken.metadata, name: `bad-${at}` } })), { maxBytes: 2_000 }).answer;
  expect(some.object.items.length).toBeLessThan(20);
  expect(some.brief).toContain(`지금 이상해 보이는 20개를 맨 앞에 두었고 그 가운데 ${some.object.items.length}개를 실었다`);
});
