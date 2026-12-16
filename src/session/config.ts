// 세션 실행기의 설정. 환경을 읽지 않는다: 진입점(src/main/session-executor.ts)이 환경 표를 넘기면 값(SessionSettings)으로 바꾼다.
// 작업자 실행기와 함께 바뀌어야 하는 규칙(감독 주소·이름의 꼴, revision 꼴, 재접속·수신 정책, 시각 값)은 src/main/executor.ts와
// src/executor/runtime.ts에서 가져온다. 사본을 두지 않는다.
import { isAbsolute, join } from "node:path";
import { parsePrincipal } from "../contract/v1/index.ts";
import { REVISION, type ExecutorSettings, type SupervisorTarget } from "../executor/runtime.ts";
import { DNS_NAME, RECEIVE, RECONNECT, supervisorAddress, TIMING } from "../main/executor.ts";
import { parseIdentityUri } from "../transport/tls-policy.ts";

// 읽는 환경. 출처와 없을 때의 동작은 README "세션 실행기 진입점"의 표와 같아야 한다.
export const SESSION_ENV = [
  "OLIVE_INSTANCE",
  "OLIVE_POLICY_REVISION",
  "OLIVE_PROFILE_REVISION",
  "OLIVE_SUPERVISOR_ADDR",
  "OLIVE_SUPERVISOR_SERVER_NAME",
  "OLIVE_SUPERVISOR_URI",
  "OLIVE_STORE_DIR",
  "OLIVE_TLS_DIR",
  "OLIVE_TRUST_DIR",
  "OLIVE_SIGNING_KEY_FILE",
] as const;

export interface SessionFiles {
  // 효과 서명 개인 키(Ed25519 PEM).
  readonly signingKey: string;
  // 감독의 지시 서명 공개 키(Ed25519 공개 형식 PEM).
  readonly supervisorKey: string;
  readonly certificate: string;
  readonly privateKey: string;
  readonly trustBundle: string;
}

export interface SessionSettings {
  readonly instance: string;
  readonly policyRevision: string;
  // hello의 profile_revision. 세션 실행기에는 역할 프로필 파일이 없어 환경으로 받는다.
  readonly profileRevision: string;
  readonly supervisor: SupervisorTarget;
  readonly storeDir: string;
  readonly files: SessionFiles;
  readonly timing: Pick<ExecutorSettings["timing"], "tickMs" | "stopWaitMs">;
  readonly reconnect: ExecutorSettings["reconnect"];
  readonly receive: ExecutorSettings["receive"];
}

export type SessionEnvResult =
  | { readonly ok: true; readonly settings: SessionSettings }
  | { readonly ok: false; readonly name: string; readonly problem: "missing" | "invalid" };

// 인스턴스 이름은 실행기 이름(executor/session/<인스턴스>/<저장소 ID>)의 한 칸이다. 저장소 ID 자리에 꼴이 맞는 자리값을 넣고 계약의 규칙으로 본다.
const instanceOk = (instance: string) => parsePrincipal(`executor/session/${instance}/0`)?.kind === "session_executor";

// 환경을 값으로 바꾼다. 처음 걸린 이름 하나를 돌려준다(값은 담지 않는다). 꼴은 연결 전에 거를 수 있는 것까지 본다.
export function sessionSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): SessionEnvResult {
  for (const name of SESSION_ENV) if ((env[name] ?? "") === "") return { ok: false, name, problem: "missing" };
  const value = (name: (typeof SESSION_ENV)[number]) => env[name]!;
  const invalid = (name: string): SessionEnvResult => ({ ok: false, name, problem: "invalid" });
  if (!instanceOk(value("OLIVE_INSTANCE"))) return invalid("OLIVE_INSTANCE");
  if (!REVISION.test(value("OLIVE_POLICY_REVISION"))) return invalid("OLIVE_POLICY_REVISION");
  if (!REVISION.test(value("OLIVE_PROFILE_REVISION"))) return invalid("OLIVE_PROFILE_REVISION");
  const addr = supervisorAddress(value("OLIVE_SUPERVISOR_ADDR"));
  if (addr === null) return invalid("OLIVE_SUPERVISOR_ADDR");
  if (!DNS_NAME.test(value("OLIVE_SUPERVISOR_SERVER_NAME"))) return invalid("OLIVE_SUPERVISOR_SERVER_NAME");
  if (parseIdentityUri(value("OLIVE_SUPERVISOR_URI"))?.kind !== "supervisor") return invalid("OLIVE_SUPERVISOR_URI");
  for (const name of ["OLIVE_STORE_DIR", "OLIVE_TLS_DIR", "OLIVE_TRUST_DIR", "OLIVE_SIGNING_KEY_FILE"] as const) {
    if (!isAbsolute(value(name))) return invalid(name);
  }
  const tlsDir = value("OLIVE_TLS_DIR");
  const trustDir = value("OLIVE_TRUST_DIR");
  return {
    ok: true,
    settings: {
      instance: value("OLIVE_INSTANCE"),
      policyRevision: value("OLIVE_POLICY_REVISION"),
      profileRevision: value("OLIVE_PROFILE_REVISION"),
      supervisor: { address: addr.address, port: addr.port, serverName: value("OLIVE_SUPERVISOR_SERVER_NAME"), uri: value("OLIVE_SUPERVISOR_URI") },
      storeDir: value("OLIVE_STORE_DIR"),
      // 파일 이름은 작업자 실행기 진입점과 같다(같은 차트 ConfigMap·Secret 꼴).
      files: {
        signingKey: value("OLIVE_SIGNING_KEY_FILE"),
        supervisorKey: join(trustDir, "supervisor-signing.pub"),
        certificate: join(tlsDir, "tls.crt"),
        privateKey: join(tlsDir, "tls.key"),
        trustBundle: join(trustDir, "ca-bundle.pem"),
      },
      timing: { tickMs: TIMING.tickMs, stopWaitMs: TIMING.stopWaitMs },
      reconnect: RECONNECT,
      receive: RECEIVE,
    },
  };
}
