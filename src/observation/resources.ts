// 관측 중계가 읽어 주는 Kubernetes 리소스의 전부. 여기 없는 것은 중계가 API 서버에 묻지 않고 거절한다.
// homelab의 진단 전용 ClusterRole도 같은 목록이어야 한다. RBAC은 둘째 겹이고, 칸 안의 값은 RBAC이 막지 못한다(redact.ts).
export interface Resource {
  readonly group: string;
  readonly version: string;
  readonly resource: string;
  // 응답 객체의 kind. 목록이면 끝에 List가 붙는다. 다른 kind가 오면 가림 규칙이 맞는지 알 수 없어 막는다.
  readonly kind: string;
  readonly namespaced: boolean;
}

const cluster = (group: string, version: string, resource: string, kind: string): Resource => ({ group, version, resource, kind, namespaced: false });
const namespaced = (group: string, version: string, resource: string, kind: string): Resource => ({ group, version, resource, kind, namespaced: true });

export const RESOURCES: readonly Resource[] = [
  namespaced("", "v1", "pods", "Pod"),
  namespaced("", "v1", "services", "Service"),
  namespaced("", "v1", "events", "Event"),
  cluster("", "v1", "nodes", "Node"),
  cluster("", "v1", "namespaces", "Namespace"),
  cluster("", "v1", "persistentvolumes", "PersistentVolume"),
  namespaced("", "v1", "persistentvolumeclaims", "PersistentVolumeClaim"),
  namespaced("apps", "v1", "deployments", "Deployment"),
  namespaced("apps", "v1", "replicasets", "ReplicaSet"),
  namespaced("apps", "v1", "statefulsets", "StatefulSet"),
  namespaced("apps", "v1", "daemonsets", "DaemonSet"),
  namespaced("batch", "v1", "jobs", "Job"),
  namespaced("batch", "v1", "cronjobs", "CronJob"),
  namespaced("networking.k8s.io", "v1", "ingresses", "Ingress"),
  namespaced("events.k8s.io", "v1", "events", "Event"),
  namespaced("postgresql.cnpg.io", "v1", "clusters", "Cluster"),
  namespaced("postgresql.cnpg.io", "v1", "databases", "Database"),
  namespaced("postgresql.cnpg.io", "v1", "backups", "Backup"),
  namespaced("postgresql.cnpg.io", "v1", "scheduledbackups", "ScheduledBackup"),
  namespaced("external-secrets.io", "v1", "externalsecrets", "ExternalSecret"),
  namespaced("argoproj.io", "v1alpha1", "applications", "Application"),
  namespaced("cert-manager.io", "v1", "certificates", "Certificate"),
  namespaced("cert-manager.io", "v1", "certificaterequests", "CertificateRequest"),
  namespaced("cert-manager.io", "v1", "issuers", "Issuer"),
  cluster("cert-manager.io", "v1", "clusterissuers", "ClusterIssuer"),
  namespaced("acme.cert-manager.io", "v1", "orders", "Order"),
  namespaced("acme.cert-manager.io", "v1", "challenges", "Challenge"),
];

export const apiVersionOf = ({ group, version }: Pick<Resource, "group" | "version">): string => (group === "" ? version : `${group}/${version}`);
