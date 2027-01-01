// 클러스터 전체 목록의 요약: 뺀 것을 알리고, 고장을 가리는 칸을 남기고, 좁혀 물은 답은 건드리지 않고, 자를 때는 이상한 것부터 싣는다.
import { expect, test } from "bun:test";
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
  return { sent: text, material: made.material, answer: JSON.parse(made.material.text) };
}

test("요약은 뺀 칸이 있다는 것, 전체 개수, 더 보는 법을 답의 맨 앞에 적고, 전체를 모르면 모른다고 적는다", () => {
  const items = [pod("web-0"), pod("web-1")];
  const { answer, material } = ask({ path: PODS }, "Pod", items);
  expect(Object.keys(answer)[0]).toBe("brief");
  expect(answer.object.items).toEqual(["web-0", "web-1"].map((name) => ({ namespace: "web", name, phase: "Running", ready: "1/1", restarts: 0 })));
  for (const part of ["요약이다", "여기 없는 칸은 없는 것이 아니라 뺀 것이다", "모두 2개이고 이 답에는 2개가 있다", "네임스페이스나 이름을 붙이거나 pick을 준다"]) expect(answer.brief).toContain(part);
  expect(answer.brief).not.toContain("보지 못한 것이다");
  // 항목이 다 왔으면 잘린 답이 아니고, 줄인 모드의 표시도 남는다.
  expect([material.partial, material.withheld, answer.withheld.texts > 0]).toEqual([false, true, true]);

  const count = (args: object, more: object) => /\d+[^.]*개가 있다|모두 몇[^.]*개가 있다/.exec(ask({ path: PODS, ...args }, "Pod", items, { complete: false, ...more }).answer.brief)?.[0];
  const cut = { truncated: { reason: "page_bytes", shown: 2, received: 7 } };
  expect(count({}, cut)).toBe("7개이고 이 답에는 2개가 있다");
  expect(count({}, { continue: CURSOR, metadata: { remainingItemCount: 30 } })).toBe("32개이고 이 답에는 2개가 있다");
  // 셀렉터가 있으면 API 서버가 남은 수를 적지 않아, 중계가 자른 쪽 뒤에 더 있는지 알 수 없다.
  expect(count({ labelSelector: "app=web" }, cut)).toBe("모두 몇 개인지는 모르고 이 답에는 2개가 있다");
  expect(ask({ path: PODS, continue: CURSOR }, "Pod", items).answer.brief).toContain("이 쪽부터 끝까지 2개이고");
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
      namespace: "web", name: "web-0", phase: "Running", ready: "1/2", restarts: 7, creationTimestamp: AT, conditions: [], initContainerStatuses: [],
      containerStatuses: [{ name: "app", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff", ...hidden } }, lastState: ended }, { name: "side", ready: true, restartCount: 0, state: { running: { startedAt: AT } }, lastState: {} }],
    },
    {
      namespace: "web", name: "web-1", phase: "Pending", ready: "0/1", restarts: 0, creationTimestamp: AT, containerStatuses: [],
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

  const app = { metadata, status: { sync: { status: "OutOfSync" }, health: { status: "Degraded" }, operationState: { phase: "Failed", message: "x", finishedAt: AT } } };
  expect(ask({ path: "/apis/argoproj.io/v1alpha1/applications" }, "Application", [app]).answer.object.items[0]).toMatchObject({ namespace: "web", name: "web", sync: "OutOfSync", health: "Degraded", operationState: { phase: "Failed", ...hidden, finishedAt: AT } });

  const event = { metadata, involvedObject: { kind: "Pod", name: "web-0", namespace: "web", fieldPath: "spec.containers{app}" }, type: "Warning", reason: "BackOff", message: "x", count: 41, firstTimestamp: AT, lastTimestamp: "2026-01-02T04:00:00Z" };
  expect(ask({ path: "/api/v1/events" }, "Event", [event]).answer.object.items).toEqual([
    { namespace: "web", type: "Warning", reason: "BackOff", object: "Pod/web-0", count: 41, lastTimestamp: "2026-01-02T04:00:00Z", firstTimestamp: AT, fieldPath: "spec.containers{app}", ...hidden },
  ]);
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

test("자리가 모자라면 이상한 항목과 애매한 항목을 앞에 두고 자르고, 다 들어가면 받은 차례와 커서를 그대로 둔다", () => {
  // 어느 하나도 분명한 고장은 아니거나, 다른 칸은 멀쩡해 보인다.
  const unsure = {
    unready: pod("unready", { containerStatuses: [up("app", { ready: false })] }),
    restarted: pod("restarted", { containerStatuses: [up("app", { restartCount: 1 })] }),
    "ended-before": pod("ended-before", { containerStatuses: [up("app", { lastState: { terminated: { exitCode: 0, reason: "Completed" } } })] }),
    "init-restarted": pod("init-restarted", { initContainerStatuses: [up("init", { restartCount: 2, state: { terminated: { exitCode: 0, reason: "Completed" } } })] }),
    deleting: pod("deleting", {}, { deletionTimestamp: AT }),
    "other-condition": pod("other-condition", { conditions: [{ type: "DisruptionTarget", status: "True" }] }),
    "no-phase": pod("no-phase", { phase: "two words" }),
    evicted: pod("evicted", { phase: "Failed", reason: "Evicted", containerStatuses: undefined }),
  };
  const names = Object.keys(unsure);
  const fine = [...Array.from({ length: 80 }, (_, at) => pod(`fine-${at}`)), pod("done", { phase: "Succeeded", containerStatuses: [up("app", { ready: false, state: { terminated: { exitCode: 0, reason: "Completed" } } })], conditions: [{ type: "Ready", status: "False", reason: "PodCompleted" }] })];
  const items = [...fine, ...Object.values(unsure)];
  const paged = { complete: false, continue: CURSOR, metadata: { remainingItemCount: 5 } };
  const shownIn = (answer: { object: { items: { name: string }[] } }) => answer.object.items.map(({ name }) => name);

  const whole = ask({ path: PODS }, "Pod", items, paged);
  expect([shownIn(whole.answer), whole.material.next, whole.answer.continue]).toEqual([items.map(({ metadata }) => metadata.name), CURSOR, CURSOR]);

  const cut = ask({ path: PODS }, "Pod", items, { ...paged, maxBytes: 5_000 });
  const shown = shownIn(cut.answer);
  expect([Buffer.byteLength(cut.material.text) <= 5_000, shown.length > names.length, shown.length < items.length]).toEqual([true, true, true]);
  expect(shown).toEqual([...names, ...fine.map(({ metadata }) => metadata.name)].slice(0, shown.length));
  // 자르면서 늘어나는 안내 글까지 상한에 든다.
  for (let maxBytes = 2_000; maxBytes < 12_000; maxBytes += 397) expect([maxBytes, Buffer.byteLength(ask({ path: PODS }, "Pod", items, { maxBytes }).material.text) <= maxBytes]).toEqual([maxBytes, true]);
  // 차례를 바꾼 답에는 이어 읽을 값을 주지 않는다.
  expect([cut.material.partial, cut.material.next, cut.answer.continue, cut.answer.complete]).toEqual([true, null, null, false]);
  for (const part of [`모두 94개이고 이 답에는 ${shown.length}개가 있다`, "싣지 않은 항목은 보지 못한 것이다", "이상해 보이는 8개를 앞에 두었고 그 가운데 8개를 실었다"]) expect(cut.answer.brief).toContain(part);

  // kubelet은 이미지를 받지 못해 물러난 것도 Normal로 적는다.
  const events = [["Pulled", "Normal"], ["BackOff", "Normal"], ["Killing", "Normal"], ["Failed", "Warning"]].map(([reason, type]) => ({ metadata: { name: "a", namespace: "web" }, involvedObject: { kind: "Pod", name: "web-0" }, type, reason, message: "x", count: 1, lastTimestamp: AT }));
  expect(ask({ path: "/api/v1/events" }, "Event", events).answer.object.items.map((one: { reason: string; message?: string }) => [one.reason, one.message])).toEqual([["Pulled", undefined], ["BackOff", "[withheld]"], ["Killing", "[withheld]"], ["Failed", "[withheld]"]]);
});
