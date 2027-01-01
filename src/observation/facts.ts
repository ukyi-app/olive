// 줄인 모드: 앱과 사람이 쓴 글을 주지 않고 사실(수, 시각, 이름, 정해진 낱말)만 남긴다. 가림(redact.ts)이 끝난 값을 받아 아는 칸만 옮겨 적는다.
// 가림은 "비밀로 보이는 것을 지운다"라 모르는 꼴을 놓치고, 이 파일은 "아는 것만 남긴다"라 모르는 꼴이 나갈 길이 없다. 그래서 칸의 이름과 값의 꼴이 둘 다 맞아야 남긴다.
// 표에 칸을 더할 때는 그 이름이 다른 종류의 객체에서 자유 글로 쓰이지 않는지 본다: 표는 자리가 아니라 이름에 건다. 값을 누구나 정하는 묶음(label, annotation, env)의 부모를 NODES에 넣지 않는다.
import { maskOf } from "../secret-scan/mark.ts";
import { EVENT_REASONS } from "./event-reasons.ts";
import { imageText } from "./image-tag.ts";
import { FIELD_MASK, type Redaction, type redact } from "./redact.ts";

export const WITHHELD_MARK = "[withheld]";

// texts는 표시로 바꾼 글, fields는 이름까지 뺀 칸(그 아래의 칸은 세지 않는다)의 수다.
export interface Withheld {
  readonly texts: number;
  readonly fields: number;
}

type Shape = (text: string) => boolean;
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const matches = (pattern: RegExp): Shape => (text) => pattern.test(text);
const oneOf = (...words: readonly string[]): Shape => (text) => words.includes(text);
const either = (...shapes: readonly Shape[]): Shape => (text) => shapes.some((shape) => shape(text));
const upTo = (max: number, shape: Shape): Shape => (text) => text.length <= max && shape(text);

const NAME = upTo(253, matches(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/));
const HOST = upTo(253, matches(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/));
// finalizer와 컨트롤러처럼 앞에 도메인이 붙는 이름.
const QUALIFIED = upTo(317, matches(/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/)?[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/));
// 한 낱말. 숫자나 빈칸이 섞이면 코드가 아니라 글로 본다.
const CODE = upTo(64, matches(/^[A-Za-z]+$/));
const REASON = upTo(64, matches(/^[A-Z][A-Za-z]*$/));
const KIND = upTo(63, matches(/^[A-Z][A-Za-z0-9]*$/));
const API_VERSION = upTo(253, matches(/^(?:[a-z0-9.-]+\/)?v\d{1,3}(?:(?:alpha|beta)\d{1,3})?$/));
const TIME = matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/);
const DURATION = upTo(32, matches(/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/));
const QUANTITY = upTo(32, matches(/^\d+(?:\.\d+)?(?:[eE]\d+|[numkMGTPE]|[KMGTPE]i)?$/));
const COUNT_OR_PERCENT = matches(/^\d{1,9}%?$/);
const DIGEST = matches(/^sha256:[0-9a-f]{64}$/);
// 꼴이 어긋난 태그만 표시로 바뀌므로 Keeper가 따로 옮긴다.
const IMAGE: Shape = (text) => DIGEST(text) || imageText(text) === text;
const COMMIT = matches(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const UID = matches(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const IP = upTo(45, matches(/^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7})$/));
const CRON = upTo(100, matches(/^(?:@[a-z]+|[\dA-Z*\/,?#-]+(?: [\dA-Z*\/,?#-]+){4,5})$/));
const ZONE = upTo(64, matches(/^[A-Z][A-Za-z]+(?:\/[A-Z][A-Za-z_]+){0,2}$/));
const VERSION = upTo(64, matches(/^v?\d+\.\d+(?:\.\d+)?(?:[+-][a-z0-9.+-]+)?$/));
// 객체를 가리키는 자리: spec.containers{web}.
const CONTAINER_PATH = upTo(300, matches(/^spec\.(?:containers|initContainers|ephemeralContainers)\{[a-z0-9-]+\}$/));
const TAINT = matches(/^node(?:-role)?(?:\.cloudprovider)?\.kubernetes\.io\/[a-z-]{1,63}$/);

// CNPG의 phase는 문장이다(1.31.0의 api/v1/cluster_types.go). 정해진 글자 그대로일 때만 남기므로 판이 바뀌어 문장이 달라지면 표시로 바뀐다.
const CNPG_PHASE = oneOf(
  "Cluster in healthy state", "Switchover in progress", "Failing over", "Setting up primary", "Creating a new replica", "Upgrading cluster", "Upgrading Postgres major version", "Cluster upgrade delayed",
  "Waiting for user action", "Waiting for the instances to become active", "Primary instance is being restarted in-place", "Primary instance is being restarted without a switchover",
  "Cluster cannot proceed to reconciliation due to an unknown plugin being required", "Cluster cannot proceed to reconciliation due to an error while interacting with plugins",
  "Cluster has incomplete or invalid image catalog", "Cluster is unrecoverable and needs manual intervention", "Cluster cannot execute instance online upgrade due to missing architecture binary",
  "Online upgrade in progress", "Applying configuration", "Promoting to primary cluster", "Unable to create required cluster objects", "Invalid cluster definition",
);

const names = (text: string): readonly string[] => text.trim().split(/\s+/);
function table(rows: readonly (readonly [Shape, string])[]): ReadonlyMap<string, Shape> {
  const map = new Map<string, Shape>();
  for (const [shape, list] of rows) {
    for (const name of names(list)) {
      // 나중 줄이 앞 줄을 말없이 이기면 더 느슨한 꼴로 바뀐 것을 모른다.
      if (map.has(name)) throw new Error(`두 번 적은 칸: ${name}`);
      map.set(name, shape);
    }
  }
  return map;
}

// 글로 남기는 칸과 그 값의 꼴. 배열이면 항목마다 본다. 꼴이 다르면 표시로 바꾼다.
const TEXT = table([
  [NAME, `name namespace group nodeName nominatedNodeName serviceAccountName storageClassName storageClass volumeName claimName secretName ingressClassName priorityClassName runtimeClassName serviceName podName
    currentRevision updateRevision nextPrivateKeySecretName backupName project
    currentPrimary targetPrimary instanceNames healthy replicating failed healthyPVC danglingPVC initializingPVC resizingPVC unusablePVC`],
  [HOST, "host hosts hostname externalName commonName dnsName dnsNames"],
  [QUALIFIED, "finalizers component reportingComponent reportingController driver"],
  [CODE, `status state operator effect protocol scheme pathType restartPolicy imagePullPolicy dnsPolicy concurrencyPolicy terminationMessagePolicy preemptionPolicy podManagementPolicy podReplacementPolicy completionMode
    persistentVolumeReclaimPolicy databaseReclaimPolicy volumeMode accessModes medium qosClass sessionAffinity internalTrafficPolicy externalTrafficPolicy whenDeleted whenScaled creationPolicy deletionPolicy refreshPolicy
    primaryUpdateStrategy primaryUpdateMethod method ensure hookPhase hookType syncPhase resize`],
  [either(CODE, CNPG_PHASE), "phase"],
  [either(CODE, oneOf("HTTP-01", "DNS-01")), "type"],
  [REASON, "reason"],
  [KIND, "kind"],
  [API_VERSION, "apiVersion version"],
  [TIME, `creationTimestamp deletionTimestamp startTime completionTime startedAt finishedAt stoppedAt deployedAt deployStartedAt reconciledAt observedAt firstTimestamp lastTimestamp eventTime lastObservedTime
    lastTransitionTime lastUpdateTime lastProbeTime lastHeartbeatTime lastScheduleTime lastSuccessfulTime nextScheduleTime lastCheckTime timeAdded notBefore notAfter renewalTime lastFailureTime failureTime refreshTime
    currentPrimaryTimestamp currentPrimaryFailingSinceTimestamp targetPrimaryTimestamp firstRecoverabilityPoint lastSuccessfulBackup lastFailedBackup reconciliationStartedAt reconciliationTerminatedAt presentedAt lastPhaseTransitionTime`],
  [DURATION, "duration renewBefore refreshInterval"],
  [QUANTITY, "cpu memory storage ephemeral-storage pods size sizeLimit"],
  [COUNT_OR_PERCENT, "maxSurge maxUnavailable"],
  [either(NAME, COUNT_OR_PERCENT), "port targetPort"],
  [IMAGE, "image imageID imageName images"],
  [either(COMMIT, COUNT_OR_PERCENT), "revision revisions"],
  [matches(/^\d{1,20}$/), "resourceVersion"],
  [UID, "uid"],
  [either(IP, oneOf("None")), "clusterIP clusterIPs"],
  [IP, "ip podIP hostIP loadBalancerIP externalIPs"],
  [either(IP, NAME), "address"],
  [CRON, "schedule"],
  [ZONE, "timeZone"],
  [VERSION, "kubeletVersion kernelVersion"],
  [CONTAINER_PATH, "fieldPath"],
  [TAINT, "key"],
  [oneOf("primary", "prefer-standby"), "target"],
  [matches(/^[0-9A-F]{24}$/), "beginWal endWal"],
  [matches(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/), "beginLSN endLSN"],
]);

// reason이 코드가 아니라 사람이 읽는 글인 종류. 글도 영문 한 낱말일 수 있어 REASON의 꼴로는 가를 수 없다. Order와 Challenge에는 발급 기관의 답이 든다.
const REASON_OF_KIND: ReadonlyMap<string, Shape> = new Map<string, Shape>([
  ["Event", (text) => EVENT_REASONS.has(text)],
  ["Order", () => false],
  ["Challenge", () => false],
]);

// 수와 참거짓으로 남기는 칸.
const SCALARS: ReadonlySet<string> = new Set(names(`
  replicas readyReplicas updatedReplicas availableReplicas unavailableReplicas currentReplicas terminatingReplicas collisionCount observedGeneration generation revisionHistoryLimit progressDeadlineSeconds minReadySeconds paused partition
  currentNumberScheduled desiredNumberScheduled numberAvailable numberMisscheduled numberReady numberUnavailable updatedNumberScheduled
  active failed succeeded ready terminating completions parallelism backoffLimit activeDeadlineSeconds ttlSecondsAfterFinished suspend startingDeadlineSeconds successfulJobsHistoryLimit failedJobsHistoryLimit
  exitCode signal restartCount started count terminationGracePeriodSeconds deletionGracePeriodSeconds tolerationSeconds priority hostNetwork hostPID hostIPC enableServiceLinks automountServiceAccountToken
  initialDelaySeconds periodSeconds timeoutSeconds failureThreshold successThreshold port targetPort containerPort hostPort nodePort number
  runAsUser runAsGroup fsGroup runAsNonRoot readOnlyRootFilesystem allowPrivilegeEscalation privileged readOnly optional defaultMode controller blockOwnerDeletion unschedulable
  maxSurge maxUnavailable cpu memory storage ephemeral-storage pods
  id revision retryCount automated enabled prune selfHeal requiresPruning syncWave
  presented processing wildcard isCA failedIssuanceAttempts
  instances readyInstances timelineID immediate online applied majorVersion
`));

// 안으로 들어가는 묶음. 여기 없는 이름의 묶음은 통째로 뺀다.
const NODES: ReadonlySet<string> = new Set(names(`
  metadata ownerReferences spec status template jobTemplate conditions
  containers initContainers ephemeralContainers containerStatuses initContainerStatuses ephemeralContainerStatuses state lastState waiting running terminated ports envFrom configMapRef secretRef
  livenessProbe readinessProbe startupProbe httpGet tcpSocket grpc resources limits requests capacity allocatable allocatedResources securityContext volumeMounts
  volumes persistentVolumeClaim emptyDir configMap secret projected sources hostPath csi claimRef volumeClaimTemplates persistentVolumeClaimRetentionPolicy tolerations taints addresses hostIPs podIPs nodeInfo
  strategy updateStrategy rollingUpdate active
  involvedObject regarding related series source
  rules http paths backend service port tls defaultBackend loadBalancer ingress
  health sync syncResult operationState operation destination comparedTo summary history syncPolicy automated
  issuerRef secretStoreRef target binding cluster storage walStorage instancesStatus instanceID
`));

// 앱, 사람, 컨트롤러가 쓴 글이거나 그런 글이 드는 묶음. 값이 있으면 표시 하나로 바꾼다. 여기 없는 이름은 있었다는 것도 이름 대신 수로만 알린다.
const TEXTS: ReadonlySet<string> = new Set(names(`
  message note action phaseReason error commandError commandOutput description
  annotations env command args path mountPath subPath
  repoURL targetRevision url
`));

// label은 키도 값도 사람이 정한다. 널리 쓰는 키만 남긴다.
const LABEL_MAPS: ReadonlySet<string> = new Set(["labels", "matchLabels", "selector"]);
const LABEL_KEYS: ReadonlySet<string> = new Set(names(`
  app k8s-app app.kubernetes.io/name app.kubernetes.io/instance app.kubernetes.io/component app.kubernetes.io/part-of app.kubernetes.io/managed-by
  kubernetes.io/hostname kubernetes.io/metadata.name batch.kubernetes.io/job-name job-name pod-template-hash controller-revision-hash statefulset.kubernetes.io/pod-name
  cnpg.io/cluster cnpg.io/instanceName cnpg.io/instanceRole cnpg.io/podRole
`));

// 지표의 label. 내보내는 쪽이 값을 마음대로 정하는 이름(value, path, url, version, query)은 넣지 않는다.
const LABELS = table([
  [upTo(200, matches(/^[a-zA-Z_:][a-zA-Z0-9_:]*$/)), "__name__"],
  [upTo(253, matches(/^[a-z0-9](?:[a-z0-9.\/-]*[a-z0-9])?$/)), "job exported_job"],
  [NAME, `namespace exported_namespace pod exported_pod container exported_container service exported_service node nodename deployment statefulset daemonset replicaset job_name cronjob ingress ingressclass
    persistentvolume persistentvolumeclaim storageclass resourcequota horizontalpodautoscaler cluster name exported_name created_by_name owner_name issuer_name dest_namespace project`],
  [either(upTo(259, matches(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/)), matches(/^\[[0-9a-f:]{2,45}\]:\d{1,5}$/)), "instance exported_instance"],
  [HOST, "host tls_host"],
  [either(IP, NAME), "client"],
  [IP, "pod_ip host_ip"],
  [KIND, "kind created_by_kind owner_kind issuer_kind alertname"],
  [NAME, "issuer_group"],
  [CODE, "phase reason type state mode severity alertstate sync_status health_status outcome method unit owner_is_controller"],
  [either(CODE, matches(/^[1-5](?:\d\d|xx)$/)), "status code"],
  [CODE, "condition"],
  [upTo(63, matches(/^[a-z]+(?:_[a-z]+)*$/)), "resource collector"],
  [upTo(32, matches(/^[a-z][a-z0-9._-]*$/)), "fstype interface"],
  [upTo(64, matches(/^(?:\/dev\/)?[a-z][a-z0-9._-]*(?:\/[a-z0-9._-]+)?$/)), "device"],
  [upTo(200, matches(/^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/)), "mountpoint"],
  [matches(/^(?:\+Inf|\d{1,15}(?:\.\d{1,15})?(?:e[+-]?\d{1,3})?)$/), "le quantile"],
  [matches(/^\d{1,4}$/), "cpu"],
]);
const NO_LABELS: typeof LABELS = new Map();

// 가림이 통째로 바꾼 값은 그 표시를 남긴다. 가린 것과 보여 주지 않은 것은 뜻이 다르다.
// 종류는 이 객체에서 실제로 가린 것(findings)만 받는다: 꼴만 보면 앱이 적은 "[masked:아무_글]"이 나간다.
const marksOf = ({ findings }: Redaction): ReadonlySet<string> => new Set([FIELD_MASK, ...Object.keys(findings).map(maskOf)]);

const isEmpty = (value: unknown) => value === null || value === "" || (typeof value === "object" && Object.keys(value as object).length === 0);

class Keeper {
  texts = 0;
  fields = 0;

  constructor(
    private readonly kind: string,
    private readonly marks: ReadonlySet<string>,
  ) {}

  withhold(): string {
    this.texts += 1;
    return WITHHELD_MARK;
  }

  // 빈 글은 숨긴 것이 없으므로 그대로 둔다: "메시지가 비었다"는 사실이다.
  text(value: string, shape: Shape): string {
    return value === "" || this.marks.has(value) || shape(value) ? value : this.withhold();
  }

  image(value: string): string {
    const kept = this.text(value, IMAGE);
    return kept === WITHHELD_MARK ? (imageText(value) ?? kept) : kept;
  }

  // 표에 없으면 undefined다.
  field(key: string, value: unknown): unknown {
    if (TEXTS.has(key)) return isEmpty(value) || (typeof value === "string" && this.marks.has(value)) ? value : this.withhold();
    if (value === null) return TEXT.has(key) || SCALARS.has(key) || NODES.has(key) ? null : undefined;
    if (Array.isArray(value)) return this.list(key, value);
    if (isObject(value)) return LABEL_MAPS.has(key) ? (key === "labels" ? this.labels(value) : this.selector(value)) : NODES.has(key) ? this.object(value) : undefined;
    if (typeof value !== "string") return SCALARS.has(key) ? value : undefined;
    const shape = (key === "reason" ? REASON_OF_KIND.get(this.kind) : undefined) ?? TEXT.get(key);
    if (shape !== undefined) return shape === IMAGE ? this.image(value) : this.text(value, shape);
    return SCALARS.has(key) || NODES.has(key) || LABEL_MAPS.has(key) ? this.text(value, () => false) : undefined;
  }

  // 아는 항목이 하나도 없으면 칸째 뺀다. 섞여 있으면 모르는 항목의 자리에 표시를 남긴다: 말없이 빼면 배열의 길이와 차례가 달라진다.
  list(key: string, items: readonly unknown[]): unknown {
    if (!TEXT.has(key) && !SCALARS.has(key) && !NODES.has(key)) return undefined;
    const kept = items.map((item) => (Array.isArray(item) ? undefined : this.field(key, item)));
    return items.length > 0 && kept.every((item) => item === undefined) ? undefined : kept.map((item) => (item === undefined ? this.withhold() : item));
  }

  object(value: Json): Json {
    return this.entries(value, (key, child) => this.field(key, child));
  }

  // 조건이 하나라도 빠지면 남은 조건만으로 더 많은 것을 고르는 다른 셀렉터가 된다. 그래서 통째로 표시로 바꾼다.
  selector(value: Json): Json | string {
    const { texts, fields } = this;
    const kept = this.labels(value);
    if (this.fields === fields) return kept;
    this.texts = texts;
    this.fields = fields;
    return this.withhold();
  }

  labels(value: Json): Json {
    return this.entries(value, (key, child) => {
      if (LABEL_KEYS.has(key)) return typeof child === "string" ? this.text(child, NAME) : undefined;
      // 빈 목록은 조건이 아니라서 빠진 것으로 세지 않는다.
      if (key === "matchExpressions" && Array.isArray(child) && child.length === 0) return child;
      return key === "matchLabels" && isObject(child) ? this.labels(child) : undefined;
    });
  }

  entries(value: Json, each: (key: string, child: unknown) => unknown): Json {
    const out: Json = {};
    for (const [key, child] of Object.entries(value)) {
      const kept = each(key, child);
      if (kept === undefined) this.fields += 1;
      else out[key] = kept;
    }
    return out;
  }
}

export interface FactsView {
  // redact와 같은 자리에 끼운다. 가린 뒤에 아는 칸만 남긴다.
  readonly mask: typeof redact;
  // mask가 낸 값 가운데 답에 실은 것의 합. 상한에 걸려 싣지 않은 것은 세지 않는다.
  withheldIn(kept: readonly unknown[]): Withheld;
}

// 답 하나에 하나씩 만든다. 로그의 답에는 줄 수만 남고, 묶은 칸은 무엇이든 뺀다.
export function createFactsView(mask: typeof redact, source: "kubernetes" | "logs" | "metrics"): FactsView {
  const counts = new WeakMap<object, Withheld>();
  const known = source === "metrics" ? LABELS : NO_LABELS;
  return {
    mask: (input, kind, whole) => {
      const masked = mask(input, kind, whole);
      const keeper = new Keeper(kind, marksOf(masked));
      const all = isObject(masked.value) ? masked.value : {};
      const value =
        source === "kubernetes"
          ? keeper.object(all)
          : keeper.entries(all, (name, text) => {
              const shape = known.get(name);
              return shape === undefined || typeof text !== "string" ? undefined : keeper.text(text, shape);
            });
      counts.set(value, { texts: keeper.texts, fields: keeper.fields });
      return { ...masked, value };
    },
    withheldIn: (kept) => {
      let texts = 0;
      let fields = 0;
      for (const item of kept) {
        const count = typeof item === "object" && item !== null ? counts.get(item) : undefined;
        texts += count?.texts ?? 0;
        fields += count?.fields ?? 0;
      }
      return { texts, fields };
    },
  };
}
