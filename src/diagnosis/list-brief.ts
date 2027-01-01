// 클러스터 전체 목록의 항목을 요약 칸으로 줄인다. 어느 목록을 줄이는지, 무엇을 남기는지, 무엇을 이상하게 보는지는 여기서만 정한다.
// 이상이 보이지 않는 항목은 짧게, 그 밖의 항목은 까닭을 가르는 칸까지 싣는다. 애매하면 이상한 쪽이다: 멀쩡한 항목이 길어지는 것이 고장이 숨는 것보다 낫다.
// 가려진 표시는 어느 비교와도 맞지 않아 이상한 쪽이 되고, 칸의 값으로는 그대로 남는다.
import type { KUBE_PATHS } from "./relay-routes.ts";

type Json = Record<string, unknown>;
// 항목에서 점으로 이은 자리의 값을 읽는다. 숨긴 묶음의 안쪽이면 그 표시를 준다.
export type Read = (path: string) => unknown;

interface Brief {
  readonly fields: (read: Read) => Json;
  readonly details: (read: Read) => Json;
  readonly fine: (read: Read) => boolean;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === "object" && Object.keys(value).length === 0);
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : isEmpty(value) ? [] : [value]);
const first = (read: Read, ...paths: readonly string[]): unknown => paths.map(read).find((value) => value !== undefined && value !== null);
// 자리의 마지막 이름을 그대로 쓴다: 지시문과 pick이 쓰는 이름과 같아야 모델이 이어 묻는다.
const named = (read: Read, paths: readonly string[], missing?: unknown): Json => Object.fromEntries(paths.map((path) => [path.split(".").at(-1)!, read(path) ?? missing]));

const WHO = ["metadata.namespace", "metadata.name"];
const AGE = ["metadata.creationTimestamp", "metadata.deletionTimestamp"];

// True가 정상인 조건. 나머지는 뜻이 반대거나(ReplicaFailure) 모르는 것이라 True여도 싣는다.
const GOOD_WHEN_TRUE: readonly unknown[] = ["PodReadyToStartContainers", "Initialized", "Ready", "ContainersReady", "PodScheduled", "Available", "Progressing"];
const badConditions = (read: Read) => listOf(read("status.conditions")).filter((one) => !(isObject(one) && one.status === "True" && GOOD_WHEN_TRUE.includes(one.type)));

const containersOf = (read: Read) => listOf(read("status.containerStatuses"));
const initsOf = (read: Read) => listOf(read("status.initContainerStatuses"));
const neverRestarted = (one: unknown): one is Json => isObject(one) && one.restartCount === 0 && isEmpty(one.lastState);
const isUp = (one: unknown) => neverRestarted(one) && one.ready === true && isObject(one.state) && isObject(one.state.running);
const isDone = (one: unknown) => neverRestarted(one) && isObject(one.state) && isObject(one.state.terminated) && one.state.terminated.exitCode === 0;
const containerBrief = (one: unknown) => (isObject(one) ? { name: one.name, ready: one.ready, restartCount: one.restartCount, state: one.state, lastState: one.lastState } : one);

const POD: Brief = {
  fields: (read) => {
    const containers = containersOf(read);
    const counts = [...containers, ...initsOf(read)].map((one) => (isObject(one) ? one.restartCount : one));
    return {
      ...named(read, [...WHO, "status.phase"]),
      // 아직 뜨지 못한 파드에는 컨테이너의 상태가 없다.
      ...(containers.every(isObject) ? { ready: `${containers.filter((one) => one.ready === true).length}/${containers.length || listOf(read("spec.containers")).length}` } : {}),
      ...(counts.every((count) => typeof count === "number") ? { restarts: counts.reduce((sum: number, count) => sum + (count as number), 0) } : {}),
    };
  },
  details: (read) => ({
    ...named(read, [...AGE, "status.reason", "status.message"]),
    conditions: badConditions(read),
    containerStatuses: containersOf(read).map(containerBrief),
    initContainerStatuses: initsOf(read).map(containerBrief),
  }),
  fine: (read) => {
    const containers = containersOf(read);
    if (containers.length === 0 || !isEmpty(read("metadata.deletionTimestamp")) || !initsOf(read).every((one) => isUp(one) || isDone(one))) return false;
    // 끝까지 돈 파드의 Ready는 False다.
    if (read("status.phase") === "Succeeded") return containers.every(isDone);
    return read("status.phase") === "Running" && containers.every(isUp) && badConditions(read).length === 0;
  },
};

// 바라는 수와 같아야 하는 수들. API 서버는 0인 수를 대개 적지 않으므로 없는 수는 0이다.
function workload(desired: string, ready: string, counts: readonly string[], { more = [], settled = () => true, zero = false }: { readonly more?: readonly string[]; readonly settled?: (read: Read) => boolean; readonly zero?: boolean } = {}): Brief {
  return {
    fields: (read) => ({ ...named(read, WHO), desired: read(desired), ready: read(ready) ?? 0 }),
    details: (read) => ({ ...named(read, counts, 0), ...named(read, [...more, "spec.paused", "metadata.generation", "status.observedGeneration", ...AGE]), conditions: badConditions(read) }),
    fine: (read) => {
      const wanted = read(desired);
      return (
        typeof wanted === "number" && (wanted > 0 || zero) && [ready, ...counts].every((path) => (read(path) ?? 0) === wanted) && settled(read) &&
        read("status.observedGeneration") === read("metadata.generation") && read("spec.paused") !== true && isEmpty(read("metadata.deletionTimestamp")) && badConditions(read).length === 0
      );
    },
  };
}

const OPERATION = ["status.operationState.phase", "status.operationState.message", "status.operationState.startedAt", "status.operationState.finishedAt"];
const APPLICATION: Brief = {
  fields: (read) => ({ ...named(read, WHO), sync: read("status.sync.status"), health: read("status.health.status") }),
  details: (read) => ({ healthMessage: read("status.health.message"), operationState: named(read, OPERATION), conditions: read("status.conditions"), ...named(read, AGE) }),
  fine: (read) =>
    read("status.sync.status") === "Synced" && read("status.health.status") === "Healthy" && read("status.operationState.phase") === "Succeeded" && isEmpty(read("status.conditions")) && isEmpty(read("metadata.deletionTimestamp")),
};

// 늘 있는 일을 알리는 이유. type만으로는 가를 수 없다: kubelet은 이미지를 못 받아 물러난 것(BackOff)과 컨테이너를 끝낸 것(Killing)도 Normal로 적는다.
const ROUTINE: readonly unknown[] = ["Scheduled", "Pulling", "Pulled", "Created", "Started", "SuccessfulCreate", "SuccessfulDelete", "ScalingReplicaSet", "Completed", "SawCompletedJob", "OperationStarted", "OperationCompleted", "LeaderElection"];
const event = (object: string): Brief => ({
  fields: (read) => ({
    ...named(read, ["metadata.namespace", "type", "reason"]),
    object: [read(`${object}.kind`), read(`${object}.name`)].filter((part) => part !== undefined).join("/"),
    count: first(read, "series.count", "count", "deprecatedCount"),
    lastTimestamp: first(read, "series.lastObservedTime", "lastTimestamp", "deprecatedLastTimestamp", "eventTime", "metadata.creationTimestamp"),
  }),
  details: (read) => ({ message: first(read, "message", "note"), firstTimestamp: first(read, "firstTimestamp", "deprecatedFirstTimestamp", "eventTime"), fieldPath: read(`${object}.fieldPath`) }),
  fine: (read) => read("type") === "Normal" && ROUTINE.includes(read("reason")),
});

// 네임스페이스도 이름도 없는 경로 그대로가 열쇠다. 항목마다 파드의 틀이나 배포의 이력이 들어 전체 목록이 답의 상한을 넘는 것과, 수가 많은 이벤트만 둔다.
const BRIEFS = {
  "/api/v1/pods": POD,
  "/apis/apps/v1/deployments": workload("spec.replicas", "status.readyReplicas", ["status.replicas", "status.updatedReplicas", "status.availableReplicas"]),
  // 두 판이 다르면 아직 바꾸는 중이거나 바꾸다 멈춘 것이다.
  "/apis/apps/v1/statefulsets": workload("spec.replicas", "status.readyReplicas", ["status.replicas", "status.availableReplicas"], {
    more: ["status.currentRevision", "status.updateRevision"],
    settled: (read) => read("status.currentRevision") === read("status.updateRevision"),
  }),
  "/apis/apps/v1/daemonsets": workload("status.desiredNumberScheduled", "status.numberReady", ["status.currentNumberScheduled", "status.updatedNumberScheduled", "status.numberAvailable"], {
    more: ["status.numberMisscheduled"],
    settled: (read) => (read("status.numberMisscheduled") ?? 0) === 0,
  }),
  // 지난 판의 ReplicaSet은 0개가 정상이다. 나머지는 0개로 줄여 둔 것이 물음의 까닭일 수 있다.
  "/apis/apps/v1/replicasets": workload("spec.replicas", "status.readyReplicas", ["status.replicas", "status.availableReplicas"], { zero: true }),
  "/apis/argoproj.io/v1alpha1/applications": APPLICATION,
  "/api/v1/events": event("involvedObject"),
  "/apis/events.k8s.io/v1/events": event("regarding"),
} satisfies { readonly [Path in (typeof KUBE_PATHS.namespaced)[number]]?: Brief };

export type BriefPath = keyof typeof BRIEFS;
export const isBriefPath = (path: string): path is BriefPath => Object.hasOwn(BRIEFS, path);

export interface Row {
  readonly item: unknown;
  readonly suspect: boolean;
}

export function briefOf(path: BriefPath, read: Read): Row {
  const { fields, details, fine } = BRIEFS[path];
  const suspect = !fine(read);
  return { item: suspect ? { ...fields(read), ...details(read) } : fields(read), suspect };
}

export interface Counts {
  // 이어 읽는 쪽이면 앞쪽을 뺀 수다. 모르면 null이다.
  readonly total: number | null;
  readonly continued: boolean;
  readonly shown: number;
  // 자리가 모자라 잘랐을 때만 있다.
  readonly suspects?: { readonly shown: number; readonly all: number };
}

// 모델이 빠진 칸이나 항목을 "없다"로 읽지 않게 답의 맨 앞에 싣는 글.
export function briefNotice({ total, continued, shown, suspects }: Counts): string {
  const all = total === null ? "모두 몇 개인지는 모르고" : `${continued ? "이 쪽부터 끝까지" : "모두"} ${total}개이고`;
  return [
    "요약이다. 항목마다 고른 칸만 남겼고 이상이 보이지 않는 항목은 더 짧다. 여기 없는 칸은 없는 것이 아니라 뺀 것이다",
    `${all} 이 답에는 ${shown}개가 있다`,
    ...(shown === total && suspects === undefined ? [] : ["싣지 않은 항목은 보지 못한 것이다"]),
    ...(suspects === undefined ? [] : [`이상해 보이는 ${suspects.all}개를 앞에 두었고 그 가운데 ${suspects.shown}개를 실었다`]),
    "더 보려면 path에 네임스페이스나 이름을 붙이거나 pick을 준다",
  ].join(". ");
}
