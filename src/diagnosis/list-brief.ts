// 클러스터 전체 목록의 항목을 요약 칸으로 줄인다. 어느 목록을 줄이는지, 무엇을 남기는지, 무엇을 이상하게 보는지는 여기서만 정한다.
// 이상이 보이지 않는 항목은 짧게, 그 밖의 항목은 까닭을 가르는 칸까지 싣는다. 애매하면 이상한 쪽이다: 멀쩡한 항목이 길어지는 것이 고장이 숨는 것보다 낫다.
// 가려진 표시는 어느 비교와도 맞지 않아 이상한 쪽이 되고, 칸의 값으로는 그대로 남는다.
// 관측 중계도 이 표를 쓴다: 쪽을 자르기 전에 요약이 읽는 칸만 남긴다(onlyRead). 그래서 이 파일은 실행할 때 다른 모듈을 부르지 않는다.
import type { KUBE_PATHS } from "./relay-routes.ts";

type Json = Record<string, unknown>;
// 항목에서 점으로 이은 자리의 값을 읽는다. 숨긴 묶음의 안쪽이면 그 표시를 준다.
export type Read = (path: string) => unknown;

interface Brief {
  // 아래 셋이 읽는 자리. 여기 없는 칸은 중계가 덜어 내므로 읽으면 늘 없는 것으로 보인다. 묶음이나 배열을 적으면 통째로 남는다.
  readonly reads: readonly string[];
  // 항목의 수만 세는 배열. 중계는 자리만 남기고 속을 비운다.
  readonly counted?: readonly string[];
  readonly fields: (read: Read) => Json;
  readonly details: (read: Read) => Json;
  readonly fine: (read: Read) => boolean;
  // 이상이 지나간 것만 남은 항목인가. fine이 아닌 항목에만 묻는다.
  readonly past?: (read: Read) => boolean;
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
// 컨테이너를 모두 다시 띄우는 규칙이 있는 파드에는 이 조건이 늘 붙는다. 다시 띄우는 중일 때만 True다.
const GOOD_WHEN_FALSE: readonly unknown[] = ["AllContainersRestarting"];
const isGood = (one: unknown) => isObject(one) && ((one.status === "True" && GOOD_WHEN_TRUE.includes(one.type)) || (one.status === "False" && GOOD_WHEN_FALSE.includes(one.type)));
const badConditions = (read: Read) => listOf(read("status.conditions")).filter((one) => !isGood(one));
// 도는 파드는 Ready가 True라고 적혀 있어야 멀쩡하다. 조건이 없으면 준비됐는지 모르는 것이다.
const isReady = (read: Read) => badConditions(read).length === 0 && listOf(read("status.conditions")).some((one) => isObject(one) && one.type === "Ready");

const containersOf = (read: Read) => listOf(read("status.containerStatuses"));
const initsOf = (read: Read) => listOf(read("status.initContainerStatuses"));
// 임시 컨테이너의 실패는 파드의 phase와 조건에 드러나지 않는다.
const debuggersOf = (read: Read) => listOf(read("status.ephemeralContainerStatuses"));
const neverRestarted = (one: unknown): one is Json => isObject(one) && one.restartCount === 0 && isEmpty(one.lastState);
const runs = (one: unknown) => isObject(one) && one.ready === true && isObject(one.state) && isObject(one.state.running);
const isUp = (one: unknown) => neverRestarted(one) && runs(one);
// 자식 프로세스만 메모리 초과로 죽으면 종료 코드는 0이고 까닭이 OOMKilled다.
const finished = (one: unknown) => isObject(one) && isObject(one.state) && isObject(one.state.terminated) && one.state.terminated.exitCode === 0 && one.state.terminated.reason === "Completed";
const isDone = (one: unknown) => neverRestarted(one) && finished(one);
// 몇 번 다시 떴고 앞에서 어떻게 끝났는지 읽을 수 있다.
const isCounted = (one: unknown) => isObject(one) && Number.isSafeInteger(one.restartCount) && (isEmpty(one.lastState) || isObject(one.lastState));
const containerBrief = (one: unknown) => (isObject(one) ? { name: one.name, ready: one.ready, restartCount: one.restartCount, state: one.state, lastState: one.lastState } : one);

// 끝까지 돈 파드에서는 False인 것이 정상인 조건. 노드가 꺼지며 끝낸 파드도 Succeeded일 수 있고, 그것은 DisruptionTarget에만 드러난다.
const FALSE_WHEN_ENDED: readonly unknown[] = ["PodReadyToStartContainers", "Ready", "ContainersReady"];

// 지시문은 배포하며 다시 뜬 파드를 만든 ReplicaSet을 이 자리에서 찾는다.
const ownersOf = (read: Read): Json => ({ ownerReferences: listOf(read("metadata.ownerReferences")).map((one) => (isObject(one) ? { kind: one.kind, name: one.name } : one)) });

// 컨테이너가 떴고, 지우는 중이거나 까닭이 적힌 파드가 아니다.
const isPlain = (read: Read) => containersOf(read).length > 0 && debuggersOf(read).length === 0 && isEmpty(read("status.reason")) && isEmpty(read("metadata.deletionTimestamp"));
// 지금은 멀쩡하고 다시 뜬 적만 있다. 노드가 다시 뜨면 거의 모든 파드가 이렇게 남는다.
const isBackUp = (read: Read) =>
  isPlain(read) && isEmpty(read("status.message")) && read("status.phase") === "Running" && isReady(read) &&
  [...containersOf(read), ...initsOf(read)].every(isCounted) && containersOf(read).every(runs) && initsOf(read).every((one) => runs(one) || finished(one));
// 다시 뜬 컨테이너만 남긴다. 진단의 지시문(prompt.ts)은 배포하며 다시 뜬 것을 파드를 만든 때, 지금 뜬 때(state), 앞의 끝(lastState), 컨테이너의 ready로 가르므로 이 넷은 빼지 않는다: 파드의 ready는 본 컨테이너만 센 수다.
// 앞 컨테이너가 뜬 때와 ID는 네임스페이스를 붙여 물으면 나온다.
const restartOf = (one: unknown): unknown => {
  if (!isObject(one)) return one;
  const { name, ready, restartCount, state, lastState } = one;
  const kept = { name, ready, restartCount, state, lastState };
  if (!isObject(lastState) || !isObject(lastState.terminated)) return kept;
  const { startedAt: _started, containerID: _id, ...end } = lastState.terminated;
  return { ...kept, lastState: { ...lastState, terminated: end } };
};
const restartsIn = (read: Read): Json => {
  const restarted = (all: readonly unknown[]) => all.filter((one) => !neverRestarted(one)).map(restartOf);
  const groups = { containerStatuses: restarted(containersOf(read)), initContainerStatuses: restarted(initsOf(read)) };
  return { ...named(read, ["metadata.creationTimestamp"]), ...ownersOf(read), ...Object.fromEntries(Object.entries(groups).filter(([, some]) => some.length > 0)) };
};

const POD: Brief = {
  reads: [...WHO, ...AGE, "metadata.ownerReferences", "status.phase", "status.reason", "status.message", "status.conditions", "status.containerStatuses", "status.initContainerStatuses", "status.ephemeralContainerStatuses"],
  counted: ["spec.containers"],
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
  details: (read) =>
    isBackUp(read)
      ? restartsIn(read)
      : {
          ...named(read, [...AGE, "status.reason", "status.message"]),
          ...ownersOf(read),
          conditions: badConditions(read),
          containerStatuses: containersOf(read).map(containerBrief),
          initContainerStatuses: initsOf(read).map(containerBrief),
          ...(debuggersOf(read).length === 0 ? {} : { ephemeralContainerStatuses: debuggersOf(read).map(containerBrief) }),
        },
  fine: (read) => {
    const containers = containersOf(read);
    if (!isPlain(read) || !initsOf(read).every((one) => isUp(one) || isDone(one))) return false;
    if (read("status.phase") === "Succeeded") return containers.every(isDone) && badConditions(read).every((one) => isObject(one) && FALSE_WHEN_ENDED.includes(one.type));
    return read("status.phase") === "Running" && containers.every(isUp) && isReady(read);
  },
  past: isBackUp,
};

// 바라는 수와 같아야 하는 수들. API 서버는 0인 수를 대개 적지 않으므로 없는 수는 0이다.
function workload(desired: string, ready: string, counts: readonly string[], { more = [], settled = () => true, zero = false }: { readonly more?: readonly string[]; readonly settled?: (read: Read) => boolean; readonly zero?: boolean } = {}): Brief {
  const rest = [...more, "spec.paused", "metadata.generation", "status.observedGeneration", ...AGE];
  return {
    reads: [...WHO, desired, ready, ...counts, ...rest, "status.conditions"],
    fields: (read) => ({ ...named(read, WHO), desired: read(desired), ready: read(ready) ?? 0 }),
    details: (read) => ({ ...named(read, counts, 0), ...named(read, rest), conditions: badConditions(read) }),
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
  reads: [...WHO, ...AGE, ...OPERATION, "status.sync.status", "status.health.status", "status.health.message", "status.conditions"],
  fields: (read) => ({ ...named(read, WHO), sync: read("status.sync.status"), health: read("status.health.status") }),
  details: (read) => ({ healthMessage: read("status.health.message"), operationState: named(read, OPERATION), conditions: read("status.conditions"), ...named(read, AGE) }),
  fine: (read) =>
    read("status.sync.status") === "Synced" && read("status.health.status") === "Healthy" && read("status.operationState.phase") === "Succeeded" && isEmpty(read("status.conditions")) && isEmpty(read("metadata.deletionTimestamp")),
};

// 늘 있는 일을 알리는 이유. type만으로는 가를 수 없다: kubelet은 이미지를 못 받아 물러난 것(BackOff)과 컨테이너를 끝낸 것(Killing)도 Normal로 적는다.
// 나쁜 일도 Normal로 적고 본문으로만 가르는 이유는 넣지 않는다: SawCompletedJob은 실패한 Job에도, LeaderElection은 리더 자리를 잃을 때도 온다.
const ROUTINE: readonly unknown[] = ["Scheduled", "Pulling", "Pulled", "Created", "Started", "SuccessfulCreate", "SuccessfulDelete", "ScalingReplicaSet", "Completed", "OperationStarted", "OperationCompleted"];
// 새 형식(events.k8s.io)은 한 번만 일어난 일에 횟수를 적지 않고 eventTime만 적는다. 되풀이되면 series가 생기고 eventTime은 처음 때로 남는다.
const onceAt = (read: Read): unknown => (isEmpty(read("series")) ? (read("eventTime") ?? null) : null);
const event = (object: string): Brief => ({
  reads: [
    "metadata.namespace", "type", "reason", "message", "note", "series", "eventTime", "count", "deprecatedCount", "firstTimestamp", "lastTimestamp", "deprecatedFirstTimestamp", "deprecatedLastTimestamp",
    `${object}.kind`, `${object}.name`, `${object}.fieldPath`,
  ],
  fields: (read) => ({
    ...named(read, ["metadata.namespace", "type", "reason"]),
    object: [read(`${object}.kind`), read(`${object}.name`)].filter((part) => part !== undefined).join("/"),
    // 줄인 모드의 중계는 deprecated 칸을 뺀다. 그때는 모르는 것이므로 null로 둔다.
    count: first(read, "series.count", "count", "deprecatedCount") ?? (onceAt(read) === null ? null : 1),
    lastTimestamp: first(read, "series.lastObservedTime", "lastTimestamp", "deprecatedLastTimestamp") ?? onceAt(read),
  }),
  details: (read) => ({ message: first(read, "message", "note"), firstTimestamp: first(read, "firstTimestamp", "deprecatedFirstTimestamp", "eventTime"), fieldPath: read(`${object}.fieldPath`) }),
  fine: (read) => read("type") === "Normal" && ROUTINE.includes(read("reason")),
});

// Deployment와 ReplicaSet의 다른 수는 종료 중인 파드를 세지 않는다. 이 수를 적지 않는 판이 있어, 없으면 0이라고 싣지 않는다.
const TERMINATING = { more: ["status.terminatingReplicas"], settled: (read: Read) => (read("status.terminatingReplicas") ?? 0) === 0 };

// 네임스페이스도 이름도 없는 경로 그대로가 열쇠다. 항목마다 파드의 틀이나 배포의 이력이 들어 전체 목록이 답의 상한을 넘는 것과, 수가 많은 이벤트만 둔다.
const BRIEFS = {
  "/api/v1/pods": POD,
  "/apis/apps/v1/deployments": workload("spec.replicas", "status.readyReplicas", ["status.replicas", "status.updatedReplicas", "status.availableReplicas"], TERMINATING),
  // 두 판이 다르면 아직 바꾸는 중이거나 바꾸다 멈춘 것이다. 종료 중인 파드는 준비된 수에 들고 갱신된 수에서만 빠진다.
  "/apis/apps/v1/statefulsets": workload("spec.replicas", "status.readyReplicas", ["status.replicas", "status.updatedReplicas", "status.availableReplicas"], {
    more: ["status.currentRevision", "status.updateRevision"],
    settled: (read) => read("status.currentRevision") === read("status.updateRevision"),
  }),
  "/apis/apps/v1/daemonsets": workload("status.desiredNumberScheduled", "status.numberReady", ["status.currentNumberScheduled", "status.updatedNumberScheduled", "status.numberAvailable"], {
    more: ["status.numberMisscheduled"],
    settled: (read) => (read("status.numberMisscheduled") ?? 0) === 0,
  }),
  // 지난 판의 ReplicaSet은 0개가 정상이다. 나머지는 0개로 줄여 둔 것이 물음의 까닭일 수 있다.
  "/apis/apps/v1/replicasets": workload("spec.replicas", "status.readyReplicas", ["status.replicas", "status.availableReplicas"], { ...TERMINATING, zero: true }),
  "/apis/argoproj.io/v1alpha1/applications": APPLICATION,
  "/api/v1/events": event("involvedObject"),
  "/apis/events.k8s.io/v1/events": event("regarding"),
} satisfies { readonly [Path in (typeof KUBE_PATHS.namespaced)[number]]?: Brief };

export type BriefPath = keyof typeof BRIEFS;
export const isBriefPath = (path: string): path is BriefPath => Object.hasOwn(BRIEFS, path);

// 묶음이 아닌 것이 길을 막으면 그대로 둔다: 요약이 그 자리에서 읽는 값이 전체에서 읽은 것과 같아야 한다.
function copy(from: unknown, to: Json, [key, ...rest]: readonly string[], kept: (value: unknown) => unknown): void {
  if (key === undefined || !isObject(from) || !Object.hasOwn(from, key)) return;
  const value = from[key];
  if (rest.length === 0 || !isObject(value)) to[key] = kept(value);
  else copy(value, (to[key] ??= {}) as Json, rest, kept);
}

// 항목에서 요약이 읽는 칸만 남긴다. 받은 항목은 바꾸지 않는다.
export function onlyRead(path: BriefPath, item: unknown): Json {
  const { reads, counted = [] } = BRIEFS[path] as Brief;
  const out: Json = {};
  for (const at of reads) copy(item, out, at.split("."), (value) => value);
  for (const at of counted) copy(item, out, at.split("."), (value) => listOf(value).map(() => ({})));
  return out;
}

// 자를 때 앞에 두는 차례다. bad는 지금 이상한 것(애매한 것도), past는 지금은 멀쩡하고 다시 뜬 적만 있는 것이다.
export const RANKS = ["bad", "past", "fine"] as const;

export interface Row {
  readonly item: unknown;
  readonly rank: (typeof RANKS)[number];
}

export function briefOf(path: BriefPath, read: Read): Row {
  const { fields, details, fine, past } = BRIEFS[path] as Brief;
  if (fine(read)) return { item: fields(read), rank: "fine" };
  return { item: { ...fields(read), ...details(read) }, rank: past?.(read) ? "past" : "bad" };
}

// 목록 전체의 항목 수와 그 수를 어디까지 믿는지. 이어 읽는 쪽이면 앞쪽을 뺀 수다.
export interface Total {
  readonly count: number;
  readonly known: "exactly" | "about" | "at_least";
}

export interface Counts {
  readonly total: Total;
  readonly continued: boolean;
  readonly shown: number;
  // 자리가 모자라 잘랐을 때만 있다.
  readonly cut?: Readonly<Record<"bad" | "past", { readonly shown: number; readonly all: number }>>;
}

// 모델이 빠진 칸이나 항목을 "없다"로 읽지 않게 답의 맨 앞에 싣는 글.
export function briefNotice({ total, continued, shown, cut }: Counts): string {
  const exact = total.known === "exactly";
  const all = `${continued ? "이 쪽부터 끝까지" : exact ? "모두" : "전체는"} ${{ exactly: "", about: "약 ", at_least: "적어도 " }[total.known]}${total.count}개이고`;
  return [
    "요약이다. 항목마다 고른 칸만 남겼고 이상이 보이지 않는 항목은 더 짧다. 여기 없는 칸은 요약에서 뺐을 수 있으니 없다고 읽지 않는다",
    `${all} 이 답에는 ${shown}개가 있다`,
    ...(exact && shown === total.count && cut === undefined ? [] : ["싣지 않은 항목은 보지 못한 것이다"]),
    ...(cut === undefined ? [] : [`지금 이상해 보이는 ${cut.bad.all}개를 맨 앞에 두었고 그 가운데 ${cut.bad.shown}개를 실었다`]),
    ...(cut === undefined || cut.past.all === 0 ? [] : [`지금은 멀쩡하고 다시 뜬 적만 있는 ${cut.past.all}개는 그다음에 두었고 그 가운데 ${cut.past.shown}개를 실었다`]),
    "더 보려면 path에 네임스페이스나 이름을 붙이거나 pick을 준다",
  ].join(". ");
}
