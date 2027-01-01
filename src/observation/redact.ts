// Kubernetes 객체에서 비밀이 들 수 있는 칸을 가린다. env 값, annotation, command·args는 RBAC으로 막을 수 없어 이 파일이 유일한 겹이다.
// 규칙은 경로가 아니라 칸 이름에 건다. 같은 칸이 PodTemplate, Argo의 history·operation·comparedTo 사본, 처음 보는 CRD 안에도 되풀이해 나오기 때문이다.
// 값을 아는 칸은 자리로 통째로 가린다. 나머지 글에서는 그 값이 되풀이된 자리(echoes.ts)와 비밀 검사(src/secret-scan/scan.ts)가 찾은 자리를 같은 원문에서 따로 찾아, 합친 뒤 한 번만 자른다. JSON 키는 비밀 검사만 지난다.
// 글 전체가 JSON이면 어느 칸이든 풀어서 같은 규칙으로 본다. 이름이 비밀을 뜻하는지는 names.ts가 정한다.
import { isCookieAttribute, isSecretName, isSecretPairName } from "../secret-scan/names.ts";
import { type FindingKind, namedByNeighbor, scanField, withoutInvisible } from "../secret-scan/scan.ts";
import { echoRanges, knownValues } from "./echoes.ts";

export const FIELD_MASK = "[masked]";
const BLOCKED_MASK = "[masked:blocked]";
// 실제 객체의 깊이는 스무 겹 안팎이다. 더 깊은 글은 재귀가 스택을 넘기기 전에 막는다.
const MAX_DEPTH = 64;

export class RedactionError extends Error {}

export interface Redaction {
  readonly value: unknown;
  // 칸의 자리와 메시지의 되풀이로 가린 수, 글에서 비밀 꼴로 가린 종류별 수.
  readonly fields: number;
  readonly findings: Readonly<Partial<Record<FindingKind | "blocked", number>>>;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// base64라 검사가 속을 볼 수 없거나, 이름이 비밀을 뜻하지 않아도 자격이나 장비를 가리키는 쿠버네티스의 칸.
const OPAQUE_FIELDS = new Set([
  "keyid", "lastprivatekeyhash", "data", "literal", "request", "certificate", "ca", "cabundle", "backuplabelfile", "tablespacemapfile", "machineid", "systemuuid", "commandoutput",
]);
const COOKIE_GROUP = /cookies?$/;

// 이름은 비밀 같지만 값은 Secret의 이름이나 그 안의 키 이름인 칸. 그 뜻으로 쓰는 자리에서만 남긴다: ExternalSecret의 data 항목(옆에 가져올 곳이 있다)과 CNPG의 certificates.
const isReference = (name: string, parent: string, siblings: Json): boolean =>
  (name === "secretKey" && (isObject(siblings.remoteRef) || isObject(siblings.sourceRef))) || (parent === "certificates" && /(?:CA|TLS)Secret$/.test(name));

// 답에 그대로 보이고 원인 찾기에 쓰는 칸. 가린 값과 같은 글이 여기 있으면 메시지에서도 지우지 않는다: 숨는 것 없이 이름과 포트만 사라진다.
const SHOWN_FIELDS = new Set([
  "namespace", "kind", "apiversion", "image", "images", "imageid", "type", "phase", "status", "state", "health", "protocol", "host", "path", "uid",
  "port", "containerport", "targetport", "hostport", "nodeport", "ip", "podip", "hostip", "clusterip", "cpu", "memory", "storage", "ephemeral-storage",
  "timezone", "schedule", "revision", "revisions", "targetrevision",
]);
const SHOWN_PARENTS = new Set(["labels", "matchlabels", "commonlabels", "selector", "nodeselector"]);
// 이름만으로는 다른 글이 들 수 있는 칸이라 값의 꼴까지 본다: Challenge의 reason은 토큰이 든 문장이다.
const isCodeOrTime = (rawKey: string, value: unknown) =>
  typeof value === "string" && ((rawKey === "reason" && /^[A-Z][A-Za-z]*$/.test(value)) || (/(?:At|Timestamp)$/.test(rawKey) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)));
const isShown = (key: string, parent: string) => SHOWN_FIELDS.has(key) || SHOWN_PARENTS.has(parent) || /(?:name|policy|time)$/.test(key);
// 키는 원인 찾기에 쓰고 값은 무엇이든 들 수 있는 이름-값 묶음.
const VALUE_MAPS = new Set(["annotations", "commonannotations", "data", "stringdata", "binarydata", "volumeattributes"]);
const COMMANDS = new Set(["command", "args", "manifests"]);
const NAMED_VALUES = new Set(["env", "httpheaders", "extvars", "tlas", "info"]);

// Argo source의 도구별 설정. 아는 칸만 남기고 나머지는 새 판이 더한 칸까지 가린다: values처럼 앱의 비밀이 평문으로 드는 자리다.
const HELM_KEEP = new Set(["releasename", "valuefiles", "ignoremissingvaluefiles", "version", "passcredentials", "skipcrds", "skiptests", "namespace", "kubeversion", "apiversions"]);
const KUSTOMIZE_KEEP = new Set(["nameprefix", "namesuffix", "namespace", "version", "images", "replicas", "components", "commonlabels", "forcecommonlabels", "forcecommonannotations", "labelwithoutselector"]);
const PARAMETER_KEEP = new Set(["name", "forcestring", "path"]);
const CONNECTION_KEEP = new Set(["host", "port", "user", "dbname", "sslmode"]);

// 글 전체가 따옴표로 감싼 배열 원소 하나(뒤에 쉼표가 있을 수 있다)인 로그 줄. 여러 줄로 찍은 머리글 배열을 수집기가 줄마다 나누면 값의 이름은 다른 줄에 있어, 이 줄만으로는 비밀인지 알 수 없다.
const LONE_ELEMENT = /^\s*(?:"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|`(?:\\[^]|[^`\\])*`)\s*,?\s*$/;

// whole은 input이 객체의 일부일 때 그 객체 전체다. 메시지가 되풀이하는 값은 덜어 낸 칸(env, annotation)에 있으므로, 가릴 값은 늘 전체에서 모은다.
export function redact(input: unknown, kind: string, whole: unknown = input): Redaction {
  let fields = 0;
  const findings: Partial<Record<FindingKind | "blocked", number>> = {};
  const note = (name: FindingKind | "blocked", count = 1) => {
    findings[name] = (findings[name] ?? 0) + count;
  };

  // 같은 객체를 두 번 걷는다. 첫 걸음은 가릴 값(hidden)과 보이는 값(shown)만 모으고, 둘째 걸음이 그 값을 글에서 지우며 답을 만든다. 메시지가 칸보다 먼저 나올 수 있어 한 번에 할 수 없다.
  const hidden = new Set<string>();
  const shown = new Set<string>();
  let known: ReturnType<typeof knownValues> | null = null;
  // 앱이 쓴 자료를 걷는 동안 참이다: 로그와 지표, 그리고 쿠버네티스 객체의 글에 담긴 JSON. 쿠버네티스의 칸 이름에만 맞는 예외(참조 이름)를 주지 않는다.
  let foreign = kind === "Signal";

  const hide = (value: unknown, depth = 0): void => {
    if (known !== null) return;
    if (depth > MAX_DEPTH) throw new RedactionError("too_deep");
    if (typeof value === "string") hidden.add(withoutInvisible(value));
    else if (typeof value === "number") hidden.add(String(value));
    else if (typeof value === "object" && value !== null) for (const child of Object.values(value)) hide(child, depth + 1);
  };
  // annotation 안의 사본을 걷는 동안 참이다. 그 사본의 이름과 이미지는 답에 보이지 않는다.
  let unseen = false;
  const hideParts = (parts: readonly string[]): void => {
    for (const part of parts) {
      hide(part);
      hide(unescaped(part));
    }
  };
  const show = (value: unknown): void => {
    if (unseen) return;
    if (typeof value === "number") shown.add(String(value));
    // 이미지 주소의 태그와 이름은 메시지에 따로도 나온다.
    if (typeof value === "string") for (const part of [value, ...value.split(/[:@\/]/)]) shown.add(part);
  };

  // 되풀이는 원문에서 찾는다. 비밀 검사가 가린 글에서 찾으면 값이 이미 끊겨 있고, 되풀이를 자른 글을 검사하면 값의 이름이 이미 없다.
  const text = (raw: string, isMessage = true): string => {
    if (known === null) return raw;
    const find = known;
    const { result, cuts } = scanField(withoutInvisible(raw), { ranges: (value) => (isMessage ? [...echoRanges(value), ...find(value)] : echoRanges(value)), mark: FIELD_MASK });
    fields += cuts;
    return noted(result);
  };

  // 글 전체가 JSON이면 풀어서 칸의 규칙으로 걷는다. 글로만 보면 {"name":"DB_PASSWORD","value":"…"}의 값이 비밀인지 알 수 없다. 가린 것이 없으면 받은 글을 그대로 둔다.
  // 색으로 감싼 JSON은 색을 빼야 풀린다. JSON 안의 색은 이스케이프로 적혀 있어 파서가 먼저 읽게 받은 글부터 푼다.
  const content = (raw: string, depth: number, isMessage: boolean): string => {
    const visible = withoutInvisible(raw);
    const body = parseBody(raw) ?? parseBody(visible);
    if (kind === "Signal" && depth <= 1 && LONE_ELEMENT.test(visible) && !isStructured(body)) return maskAll(raw) as string;
    if (body === undefined) {
      if (!isMessage && known === null) show(raw);
      return text(raw, isMessage);
    }
    const outer = foreign;
    foreign = true;
    try {
      const walked = JSON.stringify(walk(body, "", depth + 1));
      return text(walked === JSON.stringify(body) ? raw : walked, isMessage);
    } catch (error) {
      // 너무 깊은 본문은 그 칸만 막는다. 예외를 넘기면 로그 한 줄이 답 전체를 막는다.
      if (!(error instanceof RedactionError)) throw error;
      if (known !== null) note("blocked");
      return BLOCKED_MASK;
    } finally {
      foreign = outer;
    }
  };

  const noted = (result: ReturnType<typeof scanField>["result"]): string => {
    if (result.verdict === "clean") return result.text;
    for (const finding of result.findings) note(finding.kind, finding.count);
    if (result.verdict === "masked") return result.text;
    // 글 안에서는 자리를 짚지 못해도 이 칸이라는 것은 안다. 칸 하나를 통째로 가리면 응답 전체를 막지 않아도 된다.
    note("blocked");
    return BLOCKED_MASK;
  };

  const maskAll = (value: unknown): unknown => {
    if (value === null || value === undefined) return value;
    hide(value);
    if (Array.isArray(value)) return value.map(() => maskOne());
    return maskOne();
  };
  const maskOne = (): string => {
    fields += 1;
    return FIELD_MASK;
  };

  // 배열의 원소를 하나씩 가린다. 앞 원소가 이름인 값은 자르기 전의 배열에서 먼저 찾는다: 되풀이가 이름을 지운 뒤에는 찾을 수 없다.
  const elements = (value: readonly unknown[], each: (child: unknown) => unknown): unknown[] => {
    const named = namedByNeighbor(value);
    return value.map((child, index) => (named.has(index) ? maskAll(child) : each(child)));
  };

  // __proto__ 라는 키가 원형을 바꾸지 않고 보통 칸으로 남게 원형 없는 객체에 담는다. 가린 키가 겹치면 뒤 값이 앞 값을 지우므로 번호를 붙인다.
  const mapEntries = (value: Json, each: (key: string, child: unknown, rawKey: string) => unknown): Json => {
    const out: Json = Object.create(null);
    // 이름마다 다음 번호를 기억한다. 겹칠 때마다 2부터 세면 같은 표시가 되는 키의 수에 제곱으로 느려진다.
    const numbers = new Map<string, number>();
    for (const [raw, child] of Object.entries(value)) {
      const key = withoutInvisible(raw);
      const mapped = each(key.toLowerCase(), child, key);
      if (mapped === undefined) continue;
      const name = known === null ? key : noted(scanField(key).result);
      let unique = name;
      let n = numbers.get(name) ?? 2;
      for (; unique in out; n += 1) unique = `${name}#${n}`;
      numbers.set(name, n);
      out[unique] = mapped;
    }
    return out;
  };

  const keepOnly = (value: unknown, keep: ReadonlySet<string>, depth: number, also: (key: string, child: unknown) => unknown = () => undefined): unknown =>
    isObject(value) ? mapEntries(value, (key, child) => (keep.has(key) ? visibleField(child, key, depth) : (also(key, child) ?? maskAll(child)))) : maskAll(value);

  // 그대로 보이는 칸. 비밀 꼴만 가리고, 가린 값과 같은 글이어도 지우지 않는다.
  const visibleField = (value: unknown, key: string, depth: number): unknown => {
    if (Array.isArray(value)) return elements(value, (child) => visibleField(child, key, depth + 1));
    if (key.toLowerCase() === "host" && typeof value === "string" && value.includes("@")) {
      const at = value.lastIndexOf("@");
      const [user = "", ...password] = value.slice(0, at).split(":");
      hideParts([value.slice(0, at), user, password.join(":")]);
      fields += 1;
      return `${FIELD_MASK}@${visibleField(value.slice(at + 1), key, depth)}`;
    }
    if (typeof value === "string") return content(value, depth, false);
    if (known === null) show(value);
    return walk(value, key, depth + 1);
  };

  const eachItem = (value: unknown, item: (child: unknown) => unknown): unknown => (Array.isArray(value) ? value.map(item) : maskAll(value));

  // {name, value} 묶음은 이름과 참조(valueFrom)만 남긴다.
  const namedValues = (value: unknown, depth: number) => eachItem(value, (item) => keepOnly(item, new Set(["name", "valuefrom"]), depth + 1));
  const parameters = (value: unknown, depth: number) => eachItem(value, (item) => keepOnly(item, PARAMETER_KEEP, depth + 1));

  // annotation의 last-applied 사본에는 지금 선언에서 바뀐 옛 값이 든다. 그 사본도 같은 규칙으로 걸어 가릴 값만 모은다: 통째로 모으면 보이는 칸의 값까지 메시지에서 지워진다.
  const maskAnnotation = (value: unknown, depth: number): unknown => {
    if (known === null && typeof value === "string" && value.startsWith("{")) {
      const outer = unseen;
      unseen = true;
      try {
        walk(JSON.parse(value), "", depth + 1);
        return FIELD_MASK;
      } catch {
        // JSON이 아니면 보통 값이다.
      } finally {
        unseen = outer;
      }
    }
    return maskAll(value);
  };

  const field = (key: string, value: unknown, parent: string, depth: number, rawKey: string, siblings: Json): unknown => {
    if (key === "managedfields") return undefined;
    if (key.endsWith("annotations") && isObject(value)) return mapEntries(value, (_, child) => maskAnnotation(child, depth));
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
    // 발급 기관이 준 주문·인가 주소. 계정과 발급 건을 가리킨다.
    if ((kind === "Challenge" || kind === "Order") && (key === "url" || key === "authorizationurl" || key === "finalizeurl")) return maskAll(value);
    // ExternalSecret의 rewrite 템플릿과 태그 조건.
    if (key === "template" && parent === "transform") return maskAll(value);
    if (key === "tags" && parent === "find" && isObject(value)) return mapEntries(value, (_, child) => maskAll(child));
    // 로그의 쿠키 묶음은 쿠키 이름이 키라 이름으로 가를 수 없다. 쿠버네티스 객체의 cookie 묶음(Traefik의 sticky)은 설정이라 안을 따로 본다.
    if (foreign && COOKIE_GROUP.test(key) && isObject(value)) return mapEntries(value, (name, child) => (isCookieAttribute(name) || typeof child === "boolean" ? visibleField(child, name, depth + 1) : maskAll(child)));
    // 같은 이름의 객체(참조, 개인 키 설정)는 안을 따로 본다.
    if (typeof value !== "boolean" && (OPAQUE_FIELDS.has(key) || (isSecretName(rawKey) && (foreign || !isReference(rawKey, parent, siblings))) || (key === "value" && isSecretName(parent)))) {
      if (Array.isArray(value)) return value.map((child) => (isObject(child) ? walk(child, rawKey, depth + 1) : maskAll(child)));
      if (!isObject(value)) return maskAll(value);
    }
    if (typeof value === "string") {
      if (key === "repourl") {
        hideUrlSecrets(value);
        return text(withoutUrlSecrets(value), false);
      }
      // Ingress의 경로는 정규식일 수 있어 "이름=값"이 있을 때만 질의로 본다.
      const query = key === "path" ? (parent === "httpget" ? /[?#]/ : /\?(?=[^?]*=)/).exec(value) : null;
      if (query !== null) {
        hide(value.slice(query.index + 1));
        fields += 1;
        return text(`${value.slice(0, query.index)}?${FIELD_MASK}`, false);
      }
    }
    return isShown(key, parent) || isCodeOrTime(rawKey, value) ? visibleField(value, rawKey, depth) : walk(value, rawKey, depth + 1);
  };

  const hideUrlSecrets = (value: string): void => {
    if (!URL.canParse(value)) return hide(value);
    const url = new URL(value);
    hideParts([url.username, url.password, url.search.slice(1), url.hash.slice(1)]);
  };

  const walk = (value: unknown, parent: string, depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new RedactionError("too_deep");
    if (typeof value === "string") return content(value, depth, true);
    if (Array.isArray(value)) return elements(value, (child) => walk(child, parent, depth + 1));
    if (isObject(value)) {
      // OpenTelemetry는 이름을 key에 적는다. 쿠버네티스의 {key, value}(toleration 등)는 비밀이 아니다.
      const label = value.name ?? (foreign && depth > 0 ? value.key : undefined);
      const name = typeof label === "string" ? withoutInvisible(label) : "";
      // 로그 한 줄과 label 묶음에 이름 없이 온 value는 질의가 짝 이름을 떼어 낸 것일 수 있다(| fields value).
      const secretPair = isSecretPairName(name) || (name === "" && kind === "Signal" && depth === 0);
      return mapEntries(value, (key, child, rawKey) => (secretPair && key === "value" ? maskAll(child) : field(key, child, parent.toLowerCase(), depth, rawKey, value)));
    }
    return value;
  };

  walk(whole, "", 0);
  known = knownValues(hidden, shown);
  fields = 0;
  return { value: walk(input, "", 0), fields, findings };
}

// 로그 본문이 JSON 객체나 배열, 또는 JSON을 한 번 더 감싼 문자열이면 푼 값, 아니면 undefined다. 자릿수가 많은 정수는 풀면 다른 수가 되므로 적힌 글자 그대로 둔다.
function parseBody(text: string): unknown {
  if (!/^\s*[{["]/.test(text)) return undefined;
  try {
    return JSON.parse(text, (_, value: unknown, context?: { readonly source?: string }) => (Number.isInteger(value) && !Number.isSafeInteger(value) ? (context?.source ?? value) : value));
  } catch {
    return undefined;
  }
}

// JSON을 몇 겹으로 감싼 문자열이든 안에 객체나 배열이 있는가.
function isStructured(body: unknown): boolean {
  let inner = body;
  while (typeof inner === "string") inner = parseBody(inner);
  return typeof inner === "object" && inner !== null;
}

function unescaped(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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
