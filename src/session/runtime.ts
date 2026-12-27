// 세션 실행기(세션 파드의 제어 컨테이너)의 기동 조립. 환경을 읽지 않는다: 진입점(src/main/session-executor.ts)이 환경을 값(SessionSettings)으로
// 바꾸고 실제 파일·시계·타이머·소켓을 SessionDeps로 넘긴다. 시험은 같은 자리에 가짜를 넣는다.
//
// 기동 순서(감독 소켓 start 전의 단계가 실패하면 감독에 붙기 전에 SESSION_EXIT의 코드로 끝난다):
//   재료(서명 키·감독 공개 키·TLS 파일, 82) → 저장소 열기(83, 연 직후 저장소 ID 줄 storageIdLine) → 세대 판단(표식 70, 재시작 94, 적지 못함 83, src/session/generation.ts)
//   → 앞 세대 폴더 지우기(본체 포트에 sweep이 있고 지금 세대에 접수한 실행이 없을 때, 실패 72, src/session/sweep.ts) → SessionPeer → 접수만 된 실행의 깨짐 보고(본체 포트가 있을 때, 적지 못함 83) → ExecutorLink 하나 → TLS 클라이언트(88) → 감독 소켓 하나 start(88) → link.tick 주기
//
// - 세대 판단이 rule_missing이면 붙어서 그 보고를 보내고, 감독의 ack를 받으면 71로 끝난다(재시작 규칙이 없는 파드는 자격을 받지 않는다).
//   그 보고가 이미 확인됐으면 붙지 않고 바로 71이다. 71과 70은 kubelet의 재시작 지연에 맡긴다(J6).
// - 받은 session_stop을 적으면 94로 끝나 파드 전체 재시작을 부른다(peer.onRestart).
//
// - 실행기가 감독에 먼저 붙는다(D-55). 듣는 곳이 없다.
// - 다시 붙기 정책은 작업자 실행기와 같은 값(설정의 reconnect, 간격 최대 15초, D-197)이고 소켓(src/executor/socket.ts)이 집행한다.
// - 앞 연결에서 시작한 지시 처리가 끝나기 전에는 다시 붙지 않는다(작업자와 같은 문, src/executor/reconnect-gate.ts). settleWaitMs를 넘으면 89로 끝난다.
// - 다시 붙을 때마다 TLS 파일 셋을 다시 읽고(D-210·D-211) 만료 전에 미리 다시 붙는다(D-209). 규칙은 작업자 실행기와 같은 코드다
//   (src/executor/tls-reload.ts, socket.ts의 renew). 여기서 주는 것은 진행 중인 일의 유무(아래 renewBusy)다. 서명 키와 감독 공개 키는 기동 때 한 번 읽는다.
// - 본체 포트(deps.bodyPort)가 있으면 session_start를 처리하고(src/session/start.ts) 자격 값 틀을 그 처리의 문을 거쳐 우편함에 넣는다.
//   그 포트에 insert가 있으면 세션 입출력 판의 봉투(머리 contract로 가른다)와 값 틀을 src/session/input.ts에 넘긴다. attachTools도 있으면
//   도구 호출(src/session/tools.ts)을 걸어 tool_call을 그 연결에 싣고, tool_result 메타와 그 값 틀을 tools로 넘긴다. 없으면 그 판의 봉투는
//   link의 v1 검증이 contract_mismatch로 버리고, 값 틀은 소켓이 frame_unknown_kind로 연결을 닫는다.
//   없으면 session_start는 기록만 하고 받은 자격 값은 그 자리에서 0으로 채워 버린다(아래 refuseCredentials).
// - 연결 뒤 지시 처리(Connection.receive)가 던지거나, 소켓이 받는 처리의 실패·타이머 고장을 알리면 89로 끝나 컨테이너 재시작에 맡긴다.
// - 끝낼 때 소켓을 먼저 멈추고(다시 붙지 않게) 본체를 정리한 뒤, 소켓 stop()의 끝을 상한(stopWaitMs) 안에서 기다리고 TLS 클라이언트를 닫는다.
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { ExecutorLink } from "../executor/link.ts";
import { EXECUTOR_EXIT, PUBLIC_KEY_PEM, storageIdLine } from "../executor/runtime.ts";
import { createCredentialInbox } from "../executor/credential-inbox.ts";
import { untilDeadline } from "../executor/deadline.ts";
import { createReconnectGate } from "../executor/reconnect-gate.ts";
import { createExecutorSocket, type ExecutorSocket, type SocketEvent } from "../executor/socket.ts";
import { GENERATION_MARKER } from "../executor/store.ts";
import { MaterialError, readNamed, reloadingClient, tlsReads } from "../executor/tls-reload.ts";
import type { TlsClient, TlsClientOptions } from "../transport/tls-client.ts";
import type { RawTlsMaterial } from "../transport/tls-policy.ts";
import type { SessionSettings } from "./config.ts";
import { markerDigest, settleGeneration } from "./generation.ts";
import { FailedTurns } from "./failed-turns.ts";
import { type FailedTurnPaths, isSessionIo, SessionInputs } from "./input.ts";
import { SessionPeer } from "./peer.ts";
import { quietLog } from "./quiet-log.ts";
import type { BodyPort } from "./start.ts";
import type { SessionStore } from "./store.ts";
import { notPosted, supervisorFailure, type ToolName, type ToolReply } from "./tool-wire.ts";
import { SessionTools } from "./tools.ts";
import { parseTurnReport, TURN_REPORT } from "./turn-report.ts";
import { type DecodedValue, encodeValueFrame } from "../transport/framing.ts";
import type { Transport } from "../executor/link.ts";

// 종료 코드. 이 표가 한 원천이고 README "세션 실행기 진입점"의 종료 코드 표가 같아야 한다(test/session/exit.test.ts).
// 작업자 실행기와 같은 뜻의 코드는 EXECUTOR_EXIT에서 그대로 가져온다(사본 없음). 세션 전용 코드는 70~74(D-258)에서 고르고
// 다른 진입점의 코드와 겹치지 않는다(같은 시험이 대조한다). 세션 전용 기동 실패는 kubelet의 재시작 지연에 맡긴다(J6).
// 차트의 RestartAllContainers 규칙은 94 하나에만 건다.
export const SESSION_EXIT = {
  config: EXECUTOR_EXIT.config,
  material: EXECUTOR_EXIT.material,
  store: EXECUTOR_EXIT.store,
  startup_audit: EXECUTOR_EXIT.startup_audit,
  supervisor_setup: EXECUTOR_EXIT.supervisor_setup,
  fatal: EXECUTOR_EXIT.fatal,
  restart_all: EXECUTOR_EXIT.restart_all,
  // 세대 표식을 읽지 못했거나 꼴이 틀렸다(init이 돌지 않았거나 제어 전용 볼륨이 붙지 않았다).
  generation: 70,
  // 규칙 확인(D-51)이 rule_missing이다: 의도한 전체 재시작 뒤에도 표식이 같았다. 보고를 감독이 확인한 뒤 끝난다.
  rule_missing: 71,
  // 앞 세대의 세션 폴더를 지우지 못했다(링크·폴더가 아닌 항목·읽기·지우기 실패). 남은 폴더에는 앞 세대에 넣은 입력이 있을 수 있다(D-264).
  session_dir: 72,
} as const;

export type SessionStartStep = "material" | "store" | "generation" | "sweep" | "peer" | "link" | "tls" | "socket";

export interface SessionDeps {
  readText(path: string): Promise<string>;
  openStore(dir: string, now: () => number): Promise<SessionStore>;
  // 재료가 틀리면 던진다(TlsMaterialError).
  createTlsClient(options: TlsClientOptions): Pick<TlsClient, "connect" | "close">;
  // 벽시계(에포크 ms). 저장소·peer·link·TLS 기간에 쓴다.
  wallNow(): number;
  // 단조 시계(ms). 다시 붙기의 기다림과 멈춤의 기한에 쓴다. setTimer와 같은 시간 기준이어야 한다.
  monoNow(): number;
  // ms 뒤에 한 번 부른다. 돌려준 함수로 취소한다. 다시 붙기·인증서 만료·tick이 이 하나로 걸린다.
  setTimer(ms: number, fire: () => void): () => void;
  // [0, 1). 다시 붙기 간격의 흔들림.
  random(): number;
  // 사유 이름과 단계만 넘긴다. 값(키, 자격, 메시지)은 넘기지 않는다.
  log(line: string): void;
  // 시험이 기동 차례를 보는 자리.
  onStep?(step: SessionStartStep): void;
  // 본체를 띄우는 포트. 없으면 session_start를 처리하지 않는다.
  readonly bodyPort?: BodyPort;
}

export interface RunningSession {
  // 끝날 때의 종료 코드로 풀린다. 소켓 stop()과 클라이언트 닫기가 끝난 뒤다.
  readonly done: Promise<number>;
  // 요청된 멈춤. done과 같은 약속을 돌려준다(코드 0).
  stop(): Promise<number>;
  readonly link: ExecutorLink;
  readonly peer: SessionPeer;
  readonly store: SessionStore;
}

export type SessionStartResult =
  | { readonly ok: true; readonly running: RunningSession }
  | { readonly ok: false; readonly step: SessionStartStep; readonly code: number; readonly reason: string };

interface Material {
  readonly signingKey: KeyObject;
  readonly supervisorKey: KeyObject;
  readonly tls: RawTlsMaterial;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message || error.name : "unknown");

function ed25519(key: KeyObject, name: string): KeyObject {
  if (key.asymmetricKeyType !== "ed25519") throw new MaterialError(`${name}_not_ed25519`);
  return key;
}

async function readMaterial(settings: SessionSettings, readText: SessionDeps["readText"]): Promise<Material> {
  const files = settings.files;
  const [signingPem, supervisorPem, certificatePem, privateKeyPem, trustBundlePem] = await Promise.all([
    readNamed(readText, files.signingKey, "signing_key"),
    readNamed(readText, files.supervisorKey, "supervisor_key"),
    ...tlsReads(files, readText),
  ]);
  let signingKey: KeyObject;
  let supervisorKey: KeyObject;
  try {
    signingKey = createPrivateKey(signingPem);
  } catch {
    throw new MaterialError("signing_key_invalid");
  }
  try {
    supervisorKey = createPublicKey(supervisorPem);
  } catch {
    throw new MaterialError("supervisor_key_invalid");
  }
  // createPublicKey는 개인 키나 인증서에서도 공개 부분을 꺼낸다. 공개 형식 PEM 한 덩이만 받는다(작업자 실행기와 같은 규칙).
  if (!PUBLIC_KEY_PEM.test(supervisorPem)) throw new MaterialError("supervisor_key_not_public");
  return {
    signingKey: ed25519(signingKey, "signing_key"),
    supervisorKey: ed25519(supervisorKey, "supervisor_key"),
    tls: { certificatePem, privateKeyPem, trustBundlePem },
  };
}

// 소켓이 맞춘 연결에서 받은 자격 값 틀. 이 실행기는 아직 자격을 쓰는 일이 없어 받은 값을 바로 0으로 채워 버린다.
const refuseCredentials = {
  offer: (_epoch: number, credential: { readonly value: Uint8Array }) => {
    credential.value.fill(0);
    return "discarded" as const;
  },
  dropEpoch: () => {},
};

export async function startSessionExecutor(settings: SessionSettings, deps: SessionDeps, stop?: AbortSignal): Promise<SessionStartResult> {
  const step = (name: SessionStartStep) => deps.onStep?.(name);
  const fail = (at: SessionStartStep, code: number, error: unknown): SessionStartResult => {
    const reason = reasonOf(error);
    deps.log(`기동 단계 ${at}에서 멈춘다(${reason})`);
    return { ok: false, step: at, code, reason };
  };
  // 요청된 멈춤은 감독에 붙기 전이면 0으로 끝난다.
  const stopped = (at: SessionStartStep): SessionStartResult => ({ ok: false, step: at, code: 0, reason: "stopped" });

  step("material");
  let material: Material;
  try {
    material = await readMaterial(settings, deps.readText);
  } catch (error) {
    return fail("material", SESSION_EXIT.material, error);
  }
  if (stop?.aborted) return stopped("material");

  step("store");
  let store: SessionStore;
  try {
    store = await deps.openStore(settings.storeDir, deps.wallNow);
  } catch (error) {
    return fail("store", SESSION_EXIT.store, error);
  }
  deps.log(storageIdLine(store.storageId));
  if (stop?.aborted) return stopped("store");

  step("generation");
  let marker: string;
  try {
    marker = await deps.readText(settings.generationMarker);
  } catch {
    return fail("generation", SESSION_EXIT.generation, new Error("generation_unreadable"));
  }
  if (!GENERATION_MARKER.test(marker)) return fail("generation", SESSION_EXIT.generation, new Error("generation_malformed"));
  const verdict = await settleGeneration(store, { marker, podUid: settings.podUid, now: deps.wallNow() });
  if (verdict.kind === "unsaved") return fail("generation", SESSION_EXIT.store, new Error(`${verdict.step}_unsaved`));
  if (verdict.kind === "restart") {
    deps.log(`세대 판단: 파드 전체 재시작을 부른다(${verdict.reason})`);
    return { ok: false, step: "generation", code: SESSION_EXIT.restart_all, reason: verdict.reason };
  }
  const missingReport = verdict.kind === "rule_missing" ? verdict.reportId : null;
  if (missingReport !== null && store.event(missingReport)?.acked === true) {
    return fail("generation", SESSION_EXIT.rule_missing, new Error("rule_missing"));
  }
  if (stop?.aborted) return stopped("generation");

  // 지금 세대에 접수한 실행이 없으면 아직 실행 폴더를 만들지 않았으므로 뿌리 아래의 실행 폴더는 모두 앞 세대의 것이다(sweep.ts).
  // 접수한 실행이 있으면(제어만 다시 뜸) 지금 세대의 폴더가 있을 수 있어 지우지 않는다. 앞 세대의 것은 이 세대의 첫 기동이 이미 지웠다.
  const sweep = deps.bodyPort?.sweep?.bind(deps.bodyPort);
  const thisMarker = markerDigest(marker);
  if (sweep !== undefined && !store.runs().some((run) => run.start?.marker_digest === thisMarker)) {
    step("sweep");
    let swept: Awaited<ReturnType<typeof sweep>>;
    try {
      swept = await sweep();
    } catch {
      swept = { ok: false, reason: "remove_failed", root: "" };
    }
    if (!swept.ok) return fail("sweep", SESSION_EXIT.session_dir, new Error(`sweep_${swept.reason}`));
    deps.log(`앞 세대의 실행 폴더 ${swept.removed}개를 지웠다(실행 이름이 아닌 항목 ${swept.kept}개는 두었다)`);
    if (stop?.aborted) return stopped("sweep");
  }
  // peer가 부르는 끝내기. shutdown은 아래에서 정해진다. 부른 자리(지시 처리) 밖의 마이크로태스크에서 끝낸다.
  let requestExit: (code: number, reason: string) => void = () => {};
  // 우편함이 읽는 지금 연결의 번호. link는 아래에서 만든다(우편함은 offer·take 안에서만 읽는다).
  let currentEpoch: () => number | null = () => null;

  step("peer");
  let peer: SessionPeer;
  try {
    peer = new SessionPeer({
      instance: settings.instance,
      policyRevision: settings.policyRevision,
      profileRevision: settings.profileRevision,
      store,
      markerDigest: markerDigest(marker),
      signingKey: material.signingKey,
      supervisorKey: material.supervisorKey,
      now: deps.wallNow,
      log: deps.log,
      onRestart: (reason) => requestExit(SESSION_EXIT.restart_all, reason),
      onAcked: (ids) => {
        if (missingReport !== null && ids.includes(missingReport)) requestExit(SESSION_EXIT.rule_missing, "rule_missing");
      },
      mayReport: () => inputs?.quiet() !== false,
      ...(deps.bodyPort === undefined
        ? {}
        : {
            start: {
              bodyPort: deps.bodyPort,
              credentials: createCredentialInbox({ epoch: () => currentEpoch() }),
              timing: { credentialWaitMs: settings.timing.credentialWaitMs, bodyStartWaitMs: settings.timing.bodyStartWaitMs },
              setTimer: deps.setTimer,
            },
          }),
    });
  } catch (error) {
    return fail("peer", SESSION_EXIT.startup_audit, error);
  }

  // 지금 맞춘 연결의 보내기(값 틀을 싣는 tool_call용). guardedLink.open이 연결마다 바꾼다.
  let wire: { readonly epoch: number; readonly transport: Transport & { sendValue?(frame: Uint8Array): void } } | null = null;
  const attachTools = deps.bodyPort?.attachTools?.bind(deps.bodyPort);
  const tools =
    attachTools === undefined || deps.bodyPort?.insert === undefined
      ? null
      : new SessionTools({
          store,
          markerDigest: markerDigest(marker),
          setTimer: deps.setTimer,
          log: deps.log,
          epoch: () => peer.epoch(),
          // 메타는 peer의 송신 한 자리로, 값 틀은 바로 뒤에 같은 연결(wire)로 싣는다. 두 쓰기는 같은 동기 구간이라 차례가 섞이지 않는다.
          transmit: (epoch, call, runGeneration, value) => {
            const at = wire;
            if (at === null || at.epoch !== epoch || peer.epoch() !== epoch || at.transport.sendValue === undefined) return false;
            const framed = encodeValueFrame(call.call_id, call.value_digest, value);
            if (!framed.ok) return false;
            peer.deliverIo("tool_call", call, runGeneration, epoch);
            at.transport.sendValue(framed.frame);
            return true;
          },
        });
  // 제어가 스스로 내는 답 글 하나. 모델의 답과 같은 길이라 감독은 마지막으로 받은 것으로 적은 입력에 묶는다. 함정: 감독의 거절·모름도 result로 온다.
  const reply: FailedTurnPaths["reply"] = async (text, signal) => {
    let sent = false;
    const answer = await tools!.call("request_reply" satisfies ToolName, new TextEncoder().encode(JSON.stringify({ text })), signal, () => (sent = true));
    if (answer.kind === "error") return { sent, failure: answer.code };
    const failure = supervisorFailure(new TextDecoder().decode(answer.value));
    answer.value.fill(0);
    return { sent, failure };
  };
  // 넣기와 새로 열기를 정하는 길 위에서 불린다. 던지면 그 판단이 멈춘다.
  const onEnded: FailedTurnPaths["onEnded"] = (runId, turn, error) => {
    try {
      peer.turnEnded(runId, turn, error);
    } catch {
      quietLog(deps.log)("턴의 끝을 감독에 알리지 못했다");
    }
  };
  const onSettled = () => {
    try {
      peer.sendTurnEnds();
    } catch {
      quietLog(deps.log)("턴의 끝을 감독에 보내지 못했다");
    }
  };
  const insert = deps.bodyPort?.insert;
  const inputs: SessionInputs | null =
    insert === undefined
      ? null
      : new SessionInputs({
          store,
          markerDigest: markerDigest(marker),
          insert,
          now: deps.wallNow,
          monoNow: deps.monoNow,
          setTimer: deps.setTimer,
          log: deps.log,
          epoch: () => peer.epoch(),
          send: (event, epoch) => peer.deliver(event, epoch),
          verifyContext: () => peer.verifyContext(null),
          ...(tools === null
            ? {}
            : {
                onToolResult: (body, epoch) => tools.result(body, epoch),
                failed: {
                  turns: new FailedTurns({ store, now: deps.wallNow, log: deps.log }),
                  reopen: async (runId) => (await peer.starter?.reopen(runId)) === true,
                  reply,
                  calling: () => tools.busy(),
                  ...(settings.turnReports ? { onEnded, onSettled } : {}),
                },
              }),
        });
  // 연결기의 턴 보고. 감독에는 SessionInputs가 받아들인 끝만 onEnded로 간다.
  const turnReport = (args: Uint8Array): ToolReply => {
    const report = parseTurnReport(args);
    inputs?.turnReported(report);
    return report === null ? { kind: "error", code: "bad_arguments" } : { kind: "result", value: new TextEncoder().encode("{}") };
  };
  // 나머지는 본체의 도구 호출이다(모델의 호출과 연결기가 내는 실패 글).
  if (tools !== null) {
    attachTools!(async (name, args, signal) => {
      if (name === TURN_REPORT) return turnReport(args);
      const uncount = inputs?.bodyCall(name);
      if (uncount === null) {
        args.fill(0);
        return { kind: "error", code: "stopping" };
      }
      let sent = false;
      const answer = await tools.call(name, args, signal, () => (sent = true));
      // 감독에 싣지 못했거나 게시 전에 거절된 답은 사람에게 가지 않았다.
      if (!sent || notPosted(answer)) uncount?.();
      if (settings.turnReports) onSettled();
      return answer;
    });
  }

  // 앞 프로세스나 앞 세대가 정지 없이 남긴 실행을 깨짐으로 적는다(start.ts의 recover). 보내기는 연결 뒤 재전송이 맡는다.
  // rule_missing이면 적지 않는다: 보고가 부르는 정지는 전체 재시작(94)으로 정리되는데 이 파드에는 그 재시작 규칙이 없다.
  // 남은 실행은 규칙이 있는 다음 파드가 보고한다.
  if (missingReport === null && (await peer.starter?.recover()) === null) return fail("peer", SESSION_EXIT.store, new Error("recover_unsaved"));
  if (stop?.aborted) return stopped("peer");

  step("link");
  const link = new ExecutorLink(peer, { now: deps.wallNow });
  currentEpoch = () => link.epoch();

  step("tls");
  let client: Pick<TlsClient, "connect" | "close">;
  try {
    const target = {
      address: settings.supervisor.address,
      port: settings.supervisor.port,
      supervisorDnsName: settings.supervisor.serverName,
      supervisorUri: settings.supervisor.uri,
      now: deps.wallNow,
    };
    const first = deps.createTlsClient({ ...target, material: material.tls });
    client = reloadingClient(first, material.tls, target, { files: settings.files, readWaitMs: settings.timing.settleWaitMs }, deps);
  } catch (error) {
    return fail("tls", SESSION_EXIT.supervisor_setup, error);
  }

  step("socket");
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => (resolveDone = resolve));
  let ending: Promise<number> | undefined;
  let cancelTick: () => void = () => {};
  let socket: ExecutorSocket | undefined;
  let fatalReason: string | null = null;

  const shutdown = (code: number, reason: string): Promise<number> => {
    ending ??= (async () => {
      try {
        cancelTick();
      } catch {
        // 다음 tick은 ending을 보고 돌지 않는다
      }
      deps.log(`세션 실행기를 멈춘다(${reason}), 코드 ${code}`);
      peer.starter?.abort();
      inputs?.stop();
      tools?.stop();
      // 함정: 본체 정리보다 먼저 멈춘다. 본체 정리는 core의 유예만큼 걸리고, 그동안 소켓이 살아 있으면 끝내기로 한 실행기가 다시 붙는다.
      // 도구 호출은 위에서 stopping으로 이미 끝냈다(연결이 먼저 닫히면 supervisor_unavailable이 된다).
      const stopping = socket?.stop().then(
        () => true,
        () => false,
      );
      // 띄운 core를 끝낸다(SIGTERM, 유예 뒤 SIGKILL). 포트 안에서 상한이 있다.
      await deps.bodyPort?.stop?.().catch(() => {});
      if (stopping !== undefined) {
        const waited = await untilDeadline(stopping, deps.monoNow() + settings.timing.stopWaitMs, deps);
        if (waited.kind !== "done" || !waited.value) deps.log("감독 소켓이 상한 안에 멈추지 않았거나 상한을 걸지 못해 기다리지 않고 닫는다");
      }
      try {
        client.close();
      } catch {
        // 닫기의 실패가 종료를 막지 않는다
      }
      resolveDone(code);
      return code;
    })();
    return ending;
  };

  // 부른 자리(소켓 사건, 지시 처리의 거절) 밖의 마이크로태스크에서 끝낸다(socket.md: onEvent 안에서 소켓을 부르지 않는다).
  const fatal = (reason: string) => {
    if (fatalReason !== null) return;
    fatalReason = reason;
    queueMicrotask(() => void shutdown(SESSION_EXIT.fatal, reason));
  };
  requestExit = (code, reason) => queueMicrotask(() => void shutdown(code, reason));

  const onEvent = (event: SocketEvent) => {
    const detail = "reason" in event ? `(${event.reason})` : "delayMs" in event ? `(${event.delayMs}ms)` : "";
    deps.log(`감독 소켓: ${event.kind}${detail}`);
    if (event.kind === "closed") tools?.disconnected();
    if (event.kind === "closed" && event.reason === "receive_failed") fatal("receive_failed");
    if (event.kind === "retry_unavailable") fatal("retry_unavailable");
  };

  const halting = () => fatalReason !== null || ending !== undefined;
  // 연결마다 지시 처리를 문에 센다(거절이면 fatal, 다시 붙기는 그 끝을 기다린다).
  const gate = createReconnectGate({ client, waitMs: settings.timing.settleWaitMs, clock: deps, halting, fatal, log: (line) => deps.log(line) });
  const guardedLink: Pick<ExecutorLink, "open" | "isCurrent" | "epoch"> = {
    open: (transport) => {
      if (halting()) throw new Error("executor_stopping");
      const connection = link.open(transport);
      wire = { epoch: connection.epoch, transport };
      const receive = connection.receive.bind(connection);
      connection.receive = (raw) => {
        if (inputs !== null && isSessionIo(raw)) return gate.track(inputs.receive(raw, connection, () => link.isCurrent(connection)));
        // link는 같은 동기 구간에서 peer.verifyContext를 부른다. 남은 값은 다음 봉투에 쓰이지 않게 바로 비운다.
        peer.expect(raw);
        const handled = receive(raw);
        peer.expect(undefined);
        return gate.track(handled);
      };
      return connection;
    },
    isCurrent: (connection) => link.isCurrent(connection),
    epoch: () => link.epoch(),
  };

  // 미리 다시 붙기(D-209)가 "실행 있음"으로 보는 것: 연결이 끊기면 결과가 바뀔 수 있는 진행 중인 일이다(지시 처리, 띄우는 중인 실행, 입력, 도구 호출).
  // 시작된 세션 실행 자체는 들지 않는다. 세션 실행은 며칠씩 살아 그것을 바쁨으로 보면 1시간 전 강제 다시 붙기만 남고, 그때는 진행 중인
  // 입력·도구 호출이 끊긴다. 시작된 실행은 연결을 넘어 이어진다: 다시 맞춘 뒤의 인사가 그 실행을 다시 알린다.
  // 남는 틈: 본체가 턴을 도는지는 여기서 모른다. 다시 맞추는 사이에 새로 부른 도구 호출은 supervisor_unavailable로 끝난다.
  // 맞춤 답의 처리도 지시 처리에 들어, 맞춘 직후의 판단은 "있음"이다(reconnect-gate.ts의 busy). 다음에 깰 때 다시 본다.
  const renewBusy = () => gate.busy() || peer.starter?.starting() === true || inputs?.busy() === true || tools?.busy() === true;

  const socketTimer = {
    set: (callback: () => void, ms: number) => deps.setTimer(ms, callback),
    clear: (handle: unknown) => (handle as () => void)(),
  };
  const created = createExecutorSocket({
    client: gate.client,
    link: guardedLink,
    inbox: peer.starter?.sink ?? refuseCredentials,
    // 값 틀은 메타를 받은 도구 호출의 것이면 tools로, 그 밖은 입력으로 간다(입력은 기다리지 않는 값을 0으로 채워 버린다).
    ...(inputs === null ? {} : { values: { offer: (epoch: number, value: DecodedValue) => (tools?.expects(value.id) === true ? tools.offer(epoch, value) : inputs.offer(epoch, value)) } }),
    policy: settings.reconnect,
    receive: settings.receive,
    timer: socketTimer,
    random: deps.random,
    // tls-client에 넘긴 now와 같은 벽시계다(감독 인증서의 peerNotAfter와 견준다).
    expiry: { now: deps.wallNow, timer: socketTimer },
    renew: { busy: renewBusy },
    onEvent,
  });
  if (!created.ok) {
    client.close();
    return { ok: false, step: "socket", code: SESSION_EXIT.supervisor_setup, reason: created.reason };
  }
  if (stop?.aborted) {
    client.close();
    return stopped("socket");
  }
  socket = created.socket;
  socket.start();

  // 다음 tick을 걸지 못하는 것도 tick의 실패다: 걸리지 않은 채 두면 맞춤 기한을 보지 않는 실행기가 살아남는다.
  const tick = () => {
    if (ending !== undefined) return;
    try {
      link.tick();
      cancelTick = deps.setTimer(settings.timing.tickMs, tick);
    } catch {
      void shutdown(SESSION_EXIT.fatal, "tick_failed");
    }
  };
  try {
    cancelTick = deps.setTimer(settings.timing.tickMs, tick);
  } catch {
    fatal("tick_failed");
  }

  return { ok: true, running: { done, stop: () => shutdown(0, "requested"), link, peer, store } };
}
