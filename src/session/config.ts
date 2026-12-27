// 세션 실행기의 설정. 환경을 읽지 않는다: 진입점(src/main/session-executor.ts)이 환경 표를 넘기면 값(SessionSettings)으로 바꾼다.
// 작업자 실행기와 함께 바뀌어야 하는 규칙(감독 주소·이름의 꼴, revision 꼴, 재접속·수신 정책, 시각 값)은 src/main/executor.ts와
// src/executor/runtime.ts에서 가져온다. 사본을 두지 않는다.
import { isAbsolute, join } from "node:path";
import { limits, parsePrincipal } from "../contract/v1/index.ts";
import { REVISION, type ExecutorSettings, type SupervisorTarget } from "../executor/runtime.ts";
import { POD_UID } from "../executor/store.ts";
import { GENERATION_TARGET } from "../main/agent-install.ts";
import { DNS_NAME, RECEIVE, RECONNECT, supervisorAddress, TIMING } from "../main/executor.ts";
import { parseIdentityUri } from "../transport/tls-policy.ts";
import { STOP_GRACE_MS } from "./child.ts";
import { LISTENER_SCAN_MS } from "./listeners.ts";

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
  "OLIVE_POD_UID",
] as const;

// 본체 포트 스위치와 그것이 켜졌을 때만 읽는 환경. 스위치가 없거나 off면 본체 포트를 넘기지 않는다(기본 꺼짐).
export const SESSION_BODY_SWITCH = "OLIVE_SESSION_BODY";
export const SESSION_BODY_ENV = ["OLIVE_HC_BIN", "OLIVE_RELAY_DIR", "OLIVE_SESSION_DIR"] as const;

// 턴의 실패를 감독에 보고하는 스위치. 없거나 off면 보고를 적지도 보내지도 않는다(기본 꺼짐). 본체 포트가 꺼져 있으면 끝나는 턴이 없어 하는 일이 없다.
export const SESSION_TURN_REPORTS_SWITCH = "OLIVE_SESSION_TURN_REPORTS";

// 본체 포트의 고정 값(설계 2.1·2.3의 5~8).
// - uid: 본체 컨테이너의 uid/gid 10002. 자격·중계 소켓은 이 uid의 연결에만 값을 넘기고 바이트를 잇는다.
// - pollMs: 중계 소켓이 생겼는지와 hc get의 상태를 다시 보는 간격 0.5초.
// - graceMs: core·hc 명령을 끝낼 때 SIGTERM 뒤 SIGKILL까지 5초(J3). core는 그 전에 hc server stop을 먼저 부른다(body-port.ts의 endCore).
// - listenerScanMs: 시작된 실행 동안 파드 네트워크의 수신점을 보는 간격(D-250, listeners.ts).
// 본체 포트에는 따로 상한이 없다. 자격 넘기기부터 첫 idle까지 전체를 SESSION_START_TIMING.bodyStartWaitMs 하나가 끊는다.
export const SESSION_BODY = { uid: 10002, pollMs: 500, graceMs: STOP_GRACE_MS, listenerScanMs: LISTENER_SCAN_MS } as const;

export interface SessionBodySettings {
  readonly hcBin: string;
  readonly relayDir: string;
  readonly sessionDir: string;
}

export interface SessionFiles {
  // 효과 서명 개인 키(Ed25519 PEM).
  readonly signingKey: string;
  // 감독의 지시 서명 공개 키(Ed25519 공개 형식 PEM).
  readonly supervisorKey: string;
  readonly certificate: string;
  readonly privateKey: string;
  readonly trustBundle: string;
}

// session_start 뒤의 기다림 상한(src/session/start.ts).
// - 자격: 감독은 접수 영수증을 받은 그 연결로 값을 보낸다. 영수증의 전달과 값 틀의 전달이 각각 DELIVERY_MAX_MS(10초) 안이고,
//   감독의 처리 여유 10초(기본값, 관리자 미확정)를 더한다.
// - 본체: core를 띄우고 자격을 넘긴 뒤 hc가 본체의 첫 idle을 보기까지(설계 2.3의 8의 120초. 실제 Claude의 기동 시간은 미실측).
export const SESSION_START_TIMING = { credentialWaitMs: 2 * limits.DELIVERY_MAX_MS + 10_000, bodyStartWaitMs: 120_000 } as const;

export interface SessionSettings {
  readonly instance: string;
  readonly policyRevision: string;
  // hello의 profile_revision. 세션 실행기에는 역할 프로필 파일이 없어 환경으로 받는다.
  readonly profileRevision: string;
  readonly supervisor: SupervisorTarget;
  readonly storeDir: string;
  // 이 파드의 UID(차트가 downward API metadata.uid로 넘김). 저장소의 규칙 확인이 다른 파드의 것이면 새 파드다(D-51).
  readonly podUid: string;
  // init이 쓴 세대 표식의 경로. 작업자 실행기와 같은 상수다(agent-install.ts의 GENERATION_TARGET).
  readonly generationMarker: string;
  readonly files: SessionFiles;
  // 본체 포트를 켤 때의 경로. null이면 진입점이 본체 포트를 넘기지 않는다.
  readonly body: SessionBodySettings | null;
  readonly turnReports: boolean;
  // settleWaitMs는 다시 붙을 때의 기다림 하나의 상한이다(단조 시계): 앞 연결의 지시 처리(넘으면 89), TLS 파일 셋 읽기(넘으면 옛 재료로 붙는다).
  readonly timing: Pick<ExecutorSettings["timing"], "tickMs" | "stopWaitMs" | "settleWaitMs"> & {
    readonly credentialWaitMs: number;
    readonly bodyStartWaitMs: number;
  };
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
  if (!POD_UID.test(value("OLIVE_POD_UID"))) return invalid("OLIVE_POD_UID");
  // 스위치는 on·off 둘만 받는다. 다른 값은 켜지도 꺼지지도 않은 채 넘어가지 않고 81이다.
  for (const name of [SESSION_BODY_SWITCH, SESSION_TURN_REPORTS_SWITCH]) if (!["", "on", "off"].includes(env[name] ?? "")) return invalid(name);
  let body: SessionBodySettings | null = null;
  if (env[SESSION_BODY_SWITCH] === "on") {
    for (const name of SESSION_BODY_ENV) {
      const path = env[name] ?? "";
      if (path === "") return { ok: false, name, problem: "missing" };
      if (!isAbsolute(path)) return invalid(name);
    }
    body = { hcBin: env.OLIVE_HC_BIN!, relayDir: env.OLIVE_RELAY_DIR!, sessionDir: env.OLIVE_SESSION_DIR! };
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
      podUid: value("OLIVE_POD_UID"),
      generationMarker: GENERATION_TARGET,
      // 파일 이름은 작업자 실행기 진입점과 같다(같은 차트 ConfigMap·Secret 꼴).
      files: {
        signingKey: value("OLIVE_SIGNING_KEY_FILE"),
        supervisorKey: join(trustDir, "supervisor-signing.pub"),
        certificate: join(tlsDir, "tls.crt"),
        privateKey: join(tlsDir, "tls.key"),
        trustBundle: join(trustDir, "ca-bundle.pem"),
      },
      body,
      turnReports: env[SESSION_TURN_REPORTS_SWITCH] === "on",
      timing: { tickMs: TIMING.tickMs, stopWaitMs: TIMING.stopWaitMs, settleWaitMs: TIMING.settleWaitMs, ...SESSION_START_TIMING },
      reconnect: RECONNECT,
      receive: RECEIVE,
    },
  };
}
