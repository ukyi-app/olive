// Kubernetes 객체에서 비밀이 들 수 있는 칸을 가린다. env 값, annotation, command·args는 RBAC으로 막을 수 없어 이 파일이 유일한 겹이다.
// 규칙은 경로가 아니라 칸 이름에 건다. 같은 칸이 PodTemplate, Argo의 history·operation·comparedTo 사본, 처음 보는 CRD 안에도 되풀이해 나오기 때문이다.
// 값을 아는 칸은 자리로 통째로 가리고, 나머지 글과 JSON 키는 모두 비밀 검사(src/secret-scan/scan.ts)를 지난다.
import { type FindingKind, scanText } from "../secret-scan/scan.ts";

export const FIELD_MASK = "[masked]";
const BLOCKED_MASK = "[masked:blocked]";
// 실제 객체의 깊이는 스무 겹 안팎이다. 더 깊은 글은 재귀가 스택을 넘기기 전에 막는다.
const MAX_DEPTH = 64;

export class RedactionError extends Error {}

export interface Redaction {
  readonly value: unknown;
  // 칸의 자리로 가린 수와, 글에서 비밀 꼴로 가린 종류별 수.
  readonly fields: number;
  readonly findings: Readonly<Partial<Record<FindingKind | "blocked", number>>>;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// 이름만으로 값이 비밀이거나, base64라 검사가 속을 볼 수 없는 칸.
const SECRET_FIELDS = new Set([
  "password", "passwd", "passphrase", "token", "bearertoken", "secret", "clientsecret", "apikey", "apitoken", "accesskey", "accesskeyid", "secretkeyid",
  "secretaccesskey", "sessiontoken", "privatekey", "keyid", "lastprivatekeyhash",
  "data", "literal", "request", "certificate", "ca", "cabundle", "backuplabelfile", "tablespacemapfile",
  "machineid", "systemuuid",
]);
// 키는 원인 찾기에 쓰고 값은 무엇이든 들 수 있는 이름-값 묶음.
const VALUE_MAPS = new Set(["annotations", "commonannotations", "data", "stringdata", "binarydata", "volumeattributes"]);
const COMMANDS = new Set(["command", "args", "manifests"]);
// env 밖의 {name, value} 묶음(DB 서버 옵션 등)은 이름이 비밀을 뜻할 때만 값을 가린다. ndots 같은 설정 값은 원인 찾기에 쓴다.
const SECRET_NAME = /pass|secret|token|key|credential|auth/i;
const NAMED_VALUES = new Set(["env", "httpheaders", "extvars", "tlas", "info"]);

// Argo source의 도구별 설정. 아는 칸만 남기고 나머지는 새 판이 더한 칸까지 가린다: values처럼 앱의 비밀이 평문으로 드는 자리다.
const HELM_KEEP = new Set(["releasename", "valuefiles", "ignoremissingvaluefiles", "version", "passcredentials", "skipcrds", "skiptests", "namespace", "kubeversion", "apiversions"]);
const KUSTOMIZE_KEEP = new Set(["nameprefix", "namesuffix", "namespace", "version", "images", "replicas", "components", "commonlabels", "forcecommonlabels", "forcecommonannotations", "labelwithoutselector"]);
const PARAMETER_KEEP = new Set(["name", "forcestring", "path"]);
const CONNECTION_KEEP = new Set(["host", "port", "user", "dbname", "sslmode"]);

export function redact(input: unknown, kind: string): Redaction {
  let fields = 0;
  const findings: Partial<Record<FindingKind | "blocked", number>> = {};
  const note = (name: FindingKind | "blocked", count = 1) => {
    findings[name] = (findings[name] ?? 0) + count;
  };

  // 발급 기관이 준 이 두 값은 cert-manager가 상태 메시지에 그대로 되풀이한다.
  const spec = kind === "Challenge" && isObject(input) && isObject(input.spec) ? input.spec : {};
  const echoed = [spec.key, spec.token].filter((value): value is string => typeof value === "string" && value.length >= 8);

  const text = (value: string): string => {
    const known = echoed.reduce((current, secret) => current.replaceAll(secret, FIELD_MASK), value);
    const result = scanText(withoutEchoedFields(known));
    if (result.verdict === "clean") return result.text;
    for (const finding of result.findings) note(finding.kind, finding.count);
    if (result.verdict === "masked") return result.text;
    // 글 안에서는 자리를 짚지 못해도 이 칸이라는 것은 안다. 칸 하나를 통째로 가리면 응답 전체를 막지 않아도 된다.
    note("blocked");
    return BLOCKED_MASK;
  };

  const maskAll = (value: unknown): unknown => {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map(() => maskOne());
    return maskOne();
  };
  const maskOne = (): string => {
    fields += 1;
    return FIELD_MASK;
  };

  // __proto__ 라는 키가 원형을 바꾸지 않고 보통 칸으로 남게 원형 없는 객체에 담는다. 가린 키가 겹치면 뒤 값이 앞 값을 지우므로 번호를 붙인다.
  const mapEntries = (value: Json, each: (key: string, child: unknown) => unknown): Json => {
    const out: Json = Object.create(null);
    for (const [key, child] of Object.entries(value)) {
      const mapped = each(key.toLowerCase(), child);
      if (mapped === undefined) continue;
      const name = text(key);
      let unique = name;
      for (let n = 2; unique in out; n += 1) unique = `${name}#${n}`;
      out[unique] = mapped;
    }
    return out;
  };

  const keepOnly = (value: unknown, keep: ReadonlySet<string>, depth: number, also: (key: string, child: unknown) => unknown = () => undefined): unknown =>
    isObject(value) ? mapEntries(value, (key, child) => (keep.has(key) ? walk(child, key, depth + 1) : (also(key, child) ?? maskAll(child)))) : maskAll(value);

  const eachItem = (value: unknown, item: (child: unknown) => unknown): unknown => (Array.isArray(value) ? value.map(item) : maskAll(value));

  // {name, value} 묶음은 이름과 참조(valueFrom)만 남긴다.
  const namedValues = (value: unknown, depth: number) => eachItem(value, (item) => keepOnly(item, new Set(["name", "valuefrom"]), depth + 1));
  const parameters = (value: unknown, depth: number) => eachItem(value, (item) => keepOnly(item, PARAMETER_KEEP, depth + 1));

  const field = (key: string, value: unknown, parent: string, depth: number): unknown => {
    if (key === "managedfields") return undefined;
    // data는 참조 목록(ExternalSecret의 spec.data)이기도 해서 묶음일 때만 여기서 가린다.
    if (VALUE_MAPS.has(key) && (isObject(value) || key !== "data")) return isObject(value) ? mapEntries(value, (_, child) => maskAll(child)) : maskAll(value);
    if (COMMANDS.has(key)) return maskAll(value);
    if (NAMED_VALUES.has(key) && (key !== "info" || Array.isArray(value))) return namedValues(value, depth);
    if (key === "helm") return keepOnly(value, HELM_KEEP, depth, (name, child) => (name === "parameters" || name === "fileparameters" ? parameters(child, depth + 1) : undefined));
    if (key === "kustomize") return keepOnly(value, KUSTOMIZE_KEEP, depth);
    if (key === "plugin" && isObject(value)) {
      return keepOnly(value, new Set(["name"]), depth, (name, child) => (name === "env" ? namedValues(child, depth + 1) : name === "parameters" ? parameters(child, depth + 1) : undefined));
    }
    // initdb의 postInit*SQL은 역할 비밀번호를 정하는 자리로 쓰인다.
    if (key.endsWith("sql") && (typeof value === "string" || Array.isArray(value))) return maskAll(value);
    if (key === "connectionparameters") return keepOnly(value, CONNECTION_KEEP, depth);
    if (key === "flexvolume" || (key === "config" && parent === "webhook")) return maskAll(value);
    if (kind === "Challenge" && key === "key" && parent === "spec") return maskAll(value);
    // 같은 이름의 객체(참조, 개인 키 설정)는 안을 따로 본다.
    if (SECRET_FIELDS.has(key) && typeof value !== "boolean" && ![value].flat().some(isObject)) return maskAll(value);
    if (typeof value === "string") {
      if (key === "repourl") return text(withoutUrlSecrets(value));
      if (key === "path" && parent === "httpget") return text(value.replace(/[?#][\s\S]*$/, `?${FIELD_MASK}`));
    }
    return walk(value, key, depth + 1);
  };

  const walk = (value: unknown, parent: string, depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new RedactionError("too_deep");
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map((child) => walk(child, parent, depth + 1));
    if (isObject(value)) {
      const secretPair = typeof value.name === "string" && SECRET_NAME.test(value.name);
      return mapEntries(value, (key, child) => (secretPair && key === "value" ? maskAll(child) : field(key, child, parent, depth)));
    }
    return value;
  };

  return { value: walk(input, "", 0), fields, findings };
}

// 칸에서 가린 값이 이벤트와 상태 메시지에 되풀이되는 자리들. 칸 경로와 까닭은 남기고 값만 가린다.
const ECHOES: readonly (readonly [RegExp, string])[] = [
  // API 서버의 검증 오류는 거절한 값을 그대로 싣는다(env 값도). 이벤트 메시지는 1KiB에서 잘리므로 따옴표가 닫히지 않으면 끝까지 가린다.
  [/((?:Invalid|Unsupported|Duplicate) value: )(?:"(?:[^"\\]|\\.)*"|(?:"(?:[^"\\]|\\.)*"|[^"])*?(?=: [a-z]|$)|[\s\S]*)/g, `$1${FIELD_MASK}`],
  // kubelet은 실패한 훅의 명령 전체를 싣는다.
  [/(Exec lifecycle hook \()\[[\s\S]*?(?:\](?=\))|$)/g, `$1${FIELD_MASK}`],
  [/(\bcommand ')[\s\S]*?(?='(?: exited|:)|$)/g, `$1${FIELD_MASK}`],
  // 프로브 실패와 이미지 받기 실패에 주소가 질의째 나온다.
  [/(\bhttps?:\/\/[^\s"'<>?]{1,512})\?[^\s"'<>]+/gi, `$1?${FIELD_MASK}`],
  // Argo는 실패한 helm 명령 전체를 싣는다. --set의 값은 source의 parameters다.
  [/(--set(?:-string|-json|-literal|-file)?)[ =](?:'[^']*'|"[^"]*"|[^\s'"`]|'|")+/g, `$1 ${FIELD_MASK}`],
];

function withoutEchoedFields(value: string): string {
  return ECHOES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), value);
}

// 저장소 주소의 사용자 정보와 질의에는 접근 토큰이 든다. 파서가 읽지 못하는 꼴(git@host:path)은 비밀 검사에 맡긴다.
function withoutUrlSecrets(value: string): string {
  if (!value.includes("://")) return value;
  if (!URL.canParse(value)) return FIELD_MASK;
  const url = new URL(value);
  if (url.username === "" && url.password === "" && url.search === "" && url.hash === "") return value;
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}
