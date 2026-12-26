// 실행기 쪽 소켓 조립. tls-client.ts로 감독에 붙고, framing.ts의 틀로 바이트를 자르고 이어, link.ts의 ExecutorLink에 Transport로 넘긴다.
// 연결의 판단(맞춤, challenge, 세대, hello, 재전송)은 다시 만들지 않는다. 여기는 바이트와 연결의 수명, 다시 붙기의 간격까지다.
//
//   start → connect ─성공→ link.open(이 연결의 Transport) ─프레임→ connection.receive(하나씩, 받은 순서) ─닫힘→ 간격 → connect
//                   └실패→ 간격 → connect                                                                    stop → 더 붙지 않음
//
// - 연결마다 Transport(Wire) 하나, 틀 디코더 하나, link.open 한 번이다. Wire는 자기 소켓에만 쓰므로 앞 연결의 Connection이
//   늦게 보내도 새 소켓에 실리지 않는다. 닫힌 Wire의 보내기와 받은 프레임은 버린다.
// - 받은 프레임은 앞 프레임의 receive가 끝난 뒤에 다음 것을 넘긴다. receive는 검증(nonce I/O)을 기다리므로 겹쳐 부르면
//   뒤 프레임이 먼저 처리될 수 있다.
// - 처리를 기다리는 동안에도 소켓 읽기를 멈추지 않는다. 멈추면 읽지 않은 바이트 뒤에 있는 상대의 끝 알림이 앞 처리가 풀릴 때까지
//   오지 않아, 감독이 닫은 연결을 알아채지도 다시 붙지도 못한다. 대신 줄에 쌓인 틀의 바이트를 세어 상한(ReceivePolicy)을 넘으면
//   그 연결을 닫는다.
// - 틀이 거절하면 그 push에서 나온 앞의 온전한 틀도 넘기지 않고 연결을 닫는다(연결이 닫히면 link도 그 연결의 것을 받지 않는다).
//   거절과 함께 온 앞선 정상 값은 0으로 채운다.
// - 자격 값 틀은 줄에 넣지 않고 link.receive에도 넘기지 않는다. 그 연결이 맞춘 지금 연결일 때만 그 자리에서 우편함에 넘기고,
//   아니면(link의 조회가 던져도) 값을 0으로 채우고 연결을 닫는다(credential_not_synced). 줄에 넣으면 닫힐 때 줄 안의 값을 찾아
//   지우는 길이 하나 더 생긴다. 그래서 값은 같은 조각에서 그보다 앞에 받은 봉투의 처리를 기다리지 않는다.
//   연결이 끝나면 우편함이 그 연결의 값을 버린다.
// - values를 주면(세션 실행기) 값 틀(0x02)도 받는다. 값 틀은 봉투와 같은 줄에 받은 차례대로 서고, 앞 봉투의 receive가 끝난 뒤
//   그 연결이 맞춘 지금 연결일 때만 values에 넘긴다(메타 봉투의 검증이 값보다 먼저 끝난다). 아니면 0으로 채워 버린다.
// - briefs를 주면(질문을 stdin으로 받는 작업자 실행기) 값 틀을 줄에 넣지 않고 자격 값 틀처럼 그 자리에서 넘긴다. 줄에 넣으면 앞 봉투의
//   처리가 끝난 뒤에야 둘째 질문이 보여, 그 사이 첫 질문으로 띄울 수 있다. 맞춘 지금 연결이 아니면 0으로 채우고 연결을 닫는다(value_not_synced).
//   둘 다 주지 않으면 값 틀은 frame_unknown_kind로 그 연결을 닫는다.
// - bundles를 주면(변경 묶음을 내려받는 작업자 실행기) 결과 조각 틀(0x03)도 받아 질문과 같은 조건으로 그 자리에서 넘긴다. 줄에 넣지 않으므로
//   묶음은 ReceivePolicy의 상한에 들지 않고, 쥐는 양은 우편함의 묶음 하나로 묶인다. 주지 않으면 그 틀은 frame_unknown_kind다.
// - 받은 바이트의 사본은 소켓이 끝낸다. 소켓의 data 조각은 이 연결의 Wire만 소비하고(다른 data 리스너를 달지 않는다), 디코더에
//   넘긴 뒤 0으로 채운다. 연결이 어느 길로 닫히든 디코더를 끝내 조립 중이던 값을 0으로 채운다.
// - 소켓이 끝나면 그 연결의 Connection을 바로 닫는다. 기다리는 challenge는 이때 버려지고(계약 v1 "버리는 때"의 (2)),
//   다시 붙기를 기다리는 동안 남지 않는다. 그 연결의 줄에 남은 프레임은 버린다(그 연결로는 답을 보낼 수 없다).
// - 감독 인증서의 만료 정각(peerNotAfter)에 그 연결을 닫는다(peer_expired). TLS는 맺을 때만 기간을 보므로 맺은 연결은 스스로 끝나지 않는다.
//   받은 때 이미 정각이면 link에 열지 않는다. 만료를 지켜볼 수 없으면(시계가 던짐, 타이머가 기다림을 받지 않음) 열지 않거나 닫는다.
// - renew를 주면 맞춘 연결에서 감독 인증서와 자기 leaf 가운데 이른 만료가 다가올 때 미리 닫고 다시 붙는다(D-209). 남은 기간이
//   RENEW_IDLE_MS 아래면 실행이 없을 때만(renew_idle), RENEW_FORCED_MS 아래면 실행이 있어도(renew_forced). 같은 인증서로는 단계마다 한 번뿐이다.
// - 다시 붙기는 실패마다 간격을 늘리고(상한까지), 그 연결이 맞춤을 끝냈을 때만 처음 간격으로 되돌린다.
//   TLS는 붙었지만 감독이 받지 않는 연결(TLS 1.3에서는 붙은 뒤에 끊긴다, tls-client.ts)은 실패로 센다.
// 밖으로 던지지 않는다. 결과는 onEvent의 구별된 사건으로만 알린다.
import { canonicalJson, type Envelope } from "../contract/v1/index.ts";
import {
  type ArtifactFrameRejectReason,
  type ArtifactPiece,
  createMixedFrameDecoder,
  createSessionFrameDecoder,
  createWorkerFrameDecoder,
  type DecodedCredential,
  type DecodedValue,
  encodeFrame,
  FRAME_MAX_BODY_BYTES,
  FRAME_PREFIX_BYTES,
  type SessionFrameRejectReason,
  type WorkerDecodedFrame,
  type WorkerDecodeStep,
} from "../transport/framing.ts";
import { enableKeepAlive } from "../transport/keepalive.ts";
import { type ConnectFailure, type TlsClient, TlsConnectError, type VerifiedSupervisorConnection } from "../transport/tls-client.ts";
import type { BriefInbox } from "./brief-inbox.ts";
import type { BundleInbox } from "./bundle-inbox.ts";
import type { CredentialInbox } from "./credential-inbox.ts";
import type { Connection, ExecutorLink, Transport } from "./link.ts";

// setTimeout이 받는 가장 긴 기다림. 넘으면 런타임이 1ms로 바꾼다.
const TIMER_MAX_MS = 2_147_483_647;
// 미리 다시 붙기의 여유(D-209). 이 값들은 가용성의 선택이다: 보안 상한은 만료 정각 닫기(peer_expired)가 지킨다.
// 실행이 없을 때 미리 붙는 여유. 차트의 leaf 갱신(만료 240h 전)보다 짧아 그때는 새 파일이 이미 투영돼 있다.
export const RENEW_IDLE_MS = 24 * 3_600_000;
// 실행이 있어도 붙는 여유. 다시 맞추기(처음 간격)와 감독의 끊김 판정(30초)이 정각 전에 끝날 시간을 둔다.
export const RENEW_FORCED_MS = 3_600_000;
// 실행이 있어 미루는 동안 다시 보는 간격. 실행이 끝났다는 알림은 받지 않으므로 이 간격으로 본다.
export const RENEW_RECHECK_MS = 60_000;
// 틀 하나의 최대 크기(접두 + 계약 v1의 MAX_MESSAGE_BYTES). 받아 둘 양의 상한은 이보다 작을 수 없다:
// 작으면 처리 중에 온 정상 틀 하나만으로 연결이 닫힌다.
const FRAME_MAX_BYTES = FRAME_PREFIX_BYTES + FRAME_MAX_BODY_BYTES;

// 받았지만 아직 판단에 넘기지 않은 틀의 양. 숫자는 실측 전이라 부르는 쪽이 넘긴다(기본값 없음).
export interface ReceivePolicy {
  // 줄에서 처리를 기다리는 완성된 틀의 전송 길이(접두 포함) 합의 상한. FRAME_MAX_BYTES(65,540) 이상의 JavaScript 안전 정수.
  // 넘으면 그 연결을 닫는다(receive_backlog). 처리 중인 틀 하나와 디코더의 덜 온 조각은 세지 않는다.
  // 자격 값 틀도 세지 않는다: 줄에 들지 않는다. 값이 쥐는 메모리는 이 상한과 따로 묶인다(socket.md 보장 4): 우편함의 칸 하나와
  // 내준 참조 하나, 디코더의 덜 온 값 하나(각 16,384바이트 이하), 그리고 한 조각에서 완성된 값 틀 N개를 넘기는 동안의
  // N × 16,384바이트. N은 조각의 크기를 따르고 조각 크기의 상한은 이 모듈에 없다.
  readonly maxQueuedBytes: number;
}

// 다시 붙기의 간격. 숫자는 실측 전이라 부르는 쪽이 넘긴다(기본값 없음).
export interface ReconnectPolicy {
  // 처음 간격. 1 이상의 정수 ms.
  readonly initialDelayMs: number;
  // 간격의 상한. initialDelayMs 이상 TIMER_MAX_MS 이하의 정수 ms.
  readonly maxDelayMs: number;
  // 실패마다 간격에 곱하는 수. 1 이상의 유한수(1이면 늘리지 않는다).
  readonly multiplier: number;
  // 간격에서 무작위로 덜어 내는 최대 비율. 0 이상 1 미만(0이면 덜지 않는다).
  readonly jitterRatio: number;
}

export interface SocketTimer {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export type CloseReason =
  // 상대가 끝을 알렸다(틀의 경계에서).
  | "peer_ended"
  | "socket_error"
  | "socket_closed"
  // link가 그 연결을 닫았다(맞춤 기한, 세대 불일치, 저장 실패 등). 이유는 link와 worker가 안다.
  | "link_closed"
  // link.open이 던졌다.
  | "open_failed"
  // 보낼 봉투를 정규 직렬화나 틀로 만들지 못했다.
  | "encode_failed"
  // 받은 프레임의 처리(receive)가 던졌다. 그 지시의 결과를 모르므로 새 연결에서 다시 맞춘다.
  | "receive_failed"
  // 처리를 기다리는 받은 틀이 ReceivePolicy의 상한을 넘었다.
  | "receive_backlog"
  // 맞춘 지금 연결이 아닌 때(맞추기 전, 지금 연결이 아님, 연결 번호가 다름) 자격 값 틀이 왔다. 그 값은 0으로 채웠다.
  | "credential_not_synced"
  // 위와 같은 때 질문의 값 틀이나 묶음의 조각이 왔다(briefs·bundles를 준 실행기만). 그 바이트는 0으로 채웠다.
  | "value_not_synced"
  // 감독 인증서의 만료 정각이 지났다. 받은 때 이미 지났으면 link에 열기 전에 닫는다.
  | "peer_expired"
  // 감독 인증서의 만료를 지켜볼 수 없다: 만료를 지켜보는 시계가 던졌거나 NaN을 냈거나, 타이머가 기다림을 받지 않았다.
  | "expiry_unwatched"
  // 이른 만료까지 RENEW_IDLE_MS 아래이고 실행이 없어 미리 닫았다. 다시 붙으면 새로 읽은 재료로 붙는다(tls-reload.ts).
  | "renew_idle"
  // 이른 만료까지 RENEW_FORCED_MS 아래라 실행이 있어도 미리 닫았다.
  | "renew_forced"
  | "stopped"
  | SessionFrameRejectReason
  | ArtifactFrameRejectReason;

export type SocketEvent =
  | { readonly kind: "connecting"; readonly attempt: number }
  | { readonly kind: "connected"; readonly attempt: number }
  // keepalive_failed: 붙은 소켓에 keepalive를 켜거나 그 값을 넣고 되읽지 못해 link에 열지 않고 닫았다.
  | { readonly kind: "connect_failed"; readonly attempt: number; readonly reason: ConnectFailure["kind"] | "threw" | "keepalive_failed" }
  // 그 연결이 맞춤을 끝냈다. 다음 다시 붙기는 처음 간격부터다.
  | { readonly kind: "synced"; readonly attempt: number }
  | { readonly kind: "closed"; readonly attempt: number; readonly reason: CloseReason }
  | { readonly kind: "retry_scheduled"; readonly delayMs: number }
  // 타이머가 기다림을 받지 않았다(던짐). 더 붙지 않는다.
  | { readonly kind: "retry_unavailable" }
  | { readonly kind: "stopped" };

export interface ExecutorSocketOptions {
  readonly client: Pick<TlsClient, "connect">;
  // 이 소켓 하나만 이 link에 연결을 연다. 둘이 같은 link를 쓰면 서로의 연결을 닫는다.
  readonly link: Pick<ExecutorLink, "open" | "isCurrent" | "epoch">;
  // 받은 자격 값을 넘길 우편함. 작업자의 credentials와 같은 객체여야 한다.
  readonly inbox: Pick<CredentialInbox, "offer" | "dropEpoch">;
  // 받은 값 틀을 넘길 곳(세션 실행기). 넘긴 뒤 값의 소유는 받은 쪽에 있다. 주지 않으면 값 틀을 받지 않는다.
  readonly values?: ValueSink;
  // 받은 질문을 넘길 우편함(질문을 stdin으로 받는 작업자 실행기). 작업자의 briefs와 같은 객체여야 한다. values와 함께 주지 않는다.
  readonly briefs?: Pick<BriefInbox, "offer" | "dropEpoch">;
  // 받은 묶음의 조각을 넘길 우편함(변경 묶음을 내려받는 작업자 실행기). 작업자의 bundles와 같은 객체여야 한다. briefs와 함께만 준다.
  readonly bundles?: Pick<BundleInbox, "offer" | "dropEpoch">;
  readonly policy: ReconnectPolicy;
  readonly receive: ReceivePolicy;
  readonly timer: SocketTimer;
  // [0, 1)의 수. 밖의 값이면 0으로 본다(덜지 않는 쪽, 간격이 길어지는 쪽).
  readonly random: () => number;
  // 감독 인증서의 만료를 지켜보는 시계와 타이머. now는 벽시계(ms)로 tls-client.ts에 넘긴 now와 같은 시계여야 한다(peerNotAfter와 견준다).
  // timer는 다시 붙기의 timer와 같은 것이어도 된다. 남은 시간이 TIMER_MAX_MS보다 길면 그만큼씩 나눠 걸고 깨어날 때마다 다시 잰다.
  readonly expiry: { readonly now: () => number; readonly timer: SocketTimer };
  // 미리 다시 붙기(D-209). 주지 않으면 미리 붙지 않고 만료 정각에만 닫는다. 시계와 타이머는 expiry의 것을 쓴다.
  readonly renew?: RenewOptions;
  // 기록용. 기다리지 않는다. 던지거나 돌려준 약속이 거절돼도 무시한다(연결의 수명을 바꾸지 않는다).
  readonly onEvent?: (event: SocketEvent) => void;
}

export interface RenewOptions {
  // 임대 중 실행(또는 그 실행을 바꿀 수 있는 처리)이 있는가. 던지면 있는 것으로 본다(미루는 쪽). 끝을 알리지 않으므로 RENEW_RECHECK_MS마다 다시 묻는다.
  readonly busy: () => boolean;
}

export interface ValueSink {
  offer(epoch: number, value: DecodedValue): void;
}

export type SocketPhase = "idle" | "connecting" | "open" | "waiting" | "stopped";

export interface ExecutorSocket {
  // 처음 한 번만 붙기 시작한다. 그 밖에는 아무 일도 없다.
  start(): void;
  // 더 붙지 않고, 붙는 중이면 거두고, 열린 소켓을 닫는다. 몇 번째 호출이든 진행 중인 붙기가 끝나고
  // 이 소켓이 받은 모든 소켓(닫는 중인 것, 멈춘 뒤 늦게 돌아온 것 포함)의 close 뒤에 돌아온다.
  stop(): Promise<void>;
  phase(): SocketPhase;
}

export type CreateSocketResult = { readonly ok: true; readonly socket: ExecutorSocket } | { readonly ok: false; readonly reason: "policy_rejected" };

export function createExecutorSocket(options: ExecutorSocketOptions): CreateSocketResult {
  if (!validPolicy(options.policy) || !validReceive(options.receive)) return { ok: false, reason: "policy_rejected" };
  return { ok: true, socket: new Socket(options) };
}

function validReceive(receive: ReceivePolicy | undefined): boolean {
  const max = receive?.maxQueuedBytes;
  return Number.isSafeInteger(max) && (max as number) >= FRAME_MAX_BYTES;
}

function validPolicy(policy: ReconnectPolicy): boolean {
  const { initialDelayMs, maxDelayMs, multiplier, jitterRatio } = policy;
  return (
    Number.isSafeInteger(initialDelayMs) &&
    initialDelayMs >= 1 &&
    Number.isSafeInteger(maxDelayMs) &&
    maxDelayMs >= initialDelayMs &&
    maxDelayMs <= TIMER_MAX_MS &&
    Number.isFinite(multiplier) &&
    multiplier >= 1 &&
    Number.isFinite(jitterRatio) &&
    jitterRatio >= 0 &&
    jitterRatio < 1
  );
}

type RawSocket = VerifiedSupervisorConnection["socket"];

const UTF8 = new TextEncoder();

// 넘기지 않는 자격·값 틀의 값을 0으로 채운다. 그 값의 소유는 받은 쪽(이 소켓)에 있다(framing.md "거절").
function wipeCredentials(frames: readonly WorkerDecodedFrame[]): void {
  for (const frame of frames) {
    if (frame.kind === "credential") frame.credential.value.fill(0);
    else if (frame.kind === "value") frame.value.value.fill(0);
    else if (frame.kind === "artifact") frame.piece.bytes.fill(0);
  }
}

class Socket implements ExecutorSocket {
  private state: SocketPhase = "idle";
  private attempts = 0;
  // 다음 실패 뒤에 쓸 간격(덜기 전).
  private base: number;
  // 진행 중인 붙기. 끝난 결과는 attempt가 같을 때만 쓴다.
  private pending: { readonly attempt: number; readonly controller: AbortController } | null = null;
  private settling: Promise<void> = Promise.resolve();
  private current: Wire | null = null;
  // 받은 소켓마다 그 close를 기다리는 약속. close가 오면 빠진다. current를 비운 뒤에도 남으므로
  // 연달아 부른 stop이나 다른 길로 이미 닫는 중인 소켓도 stop이 끝까지 기다린다.
  private readonly unclosed = new Set<Promise<void>>();
  // 걸어 둔 기다림. 타이머가 늦게 불러도 이 표가 같을 때만 붙는다.
  private retry: { readonly handle: unknown } | null = null;
  // 마지막으로 미리 다시 붙은 인증서(이른 만료 쪽의 지문)와 그 단계(1: renew_idle, 2: renew_forced).
  // 감독이 같은 인증서를 계속 내면 다시 붙어도 판단이 같아 곧바로 되풀이되므로, 같은 인증서에는 단계마다 한 번만 붙는다.
  private renewed: { readonly fingerprint: string; readonly stage: 1 | 2 } | null = null;

  constructor(private readonly options: ExecutorSocketOptions) {
    this.base = options.policy.initialDelayMs;
  }

  phase(): SocketPhase {
    return this.state;
  }

  start(): void {
    if (this.state !== "idle") return;
    this.connect();
  }

  async stop(): Promise<void> {
    if (this.state !== "stopped") {
      this.state = "stopped";
      if (this.retry !== null) {
        const { handle } = this.retry;
        this.retry = null;
        try {
          this.options.timer.clear(handle);
        } catch {
          // 표를 비웠으므로 늦게 불려도 붙지 않는다
        }
      }
      this.pending?.controller.abort();
      if (this.current !== null) this.shut(this.current, "stopped");
      this.emit({ kind: "stopped" });
    }
    // 진행 중인 붙기가 먼저 끝나야 기다릴 소켓이 다 모인다(늦게 돌아온 소켓은 connected에서 unclosed에 든다).
    // 멈춘 뒤에는 connect가 settling을 바꾸지 않는다.
    await this.settling;
    await Promise.all(this.unclosed);
  }

  // 받은 소켓의 close를 stop이 기다리도록 unclosed에 넣는다. tls-client가 검증 직후 건 close 사건의 약속을 쓴다:
  // 소켓의 closed·destroyed는 close 사건보다 먼저 참이 될 수 있어, 그 속성으로 "이미 닫혔다"를 판정하면
  // 닫히는 중에 늦게 받은 소켓을 기다리지 않고 돌아온다.
  private track(verified: VerifiedSupervisorConnection): void {
    const gone = verified.closed;
    this.unclosed.add(gone);
    void gone.then(() => this.unclosed.delete(gone));
  }

  private emit(event: SocketEvent): void {
    let returned: unknown;
    try {
      returned = this.options.onEvent?.(event);
    } catch {
      // 기록하는 쪽의 실패가 연결의 수명을 바꾸지 않는다
      return;
    }
    // 기록은 기다리지 않는다. 약속을 돌려줬으면 그 거절을 삼켜 처리되지 않은 거절로 나가지 않게 한다.
    // Promise.resolve는 then을 읽다 던지는 값도 거절된 약속으로 바꾸므로 여기서 던지지 않는다.
    if (returned !== undefined) Promise.resolve(returned).catch(() => {});
  }

  private connect(): void {
    if (this.state === "stopped") return;
    const attempt = ++this.attempts;
    const controller = new AbortController();
    this.pending = { attempt, controller };
    this.state = "connecting";
    this.emit({ kind: "connecting", attempt });
    let connecting: Promise<VerifiedSupervisorConnection>;
    try {
      connecting = this.options.client.connect(controller.signal);
    } catch (error) {
      connecting = Promise.reject(error);
    }
    this.settling = connecting.then(
      (verified) => this.connected(attempt, verified),
      (error: unknown) => this.failed(attempt, error),
    );
  }

  private connected(attempt: number, verified: VerifiedSupervisorConnection): void {
    // 받은 소켓은 어느 길로 가든 stop이 그 close까지 기다린다.
    this.track(verified);
    // 멈춘 뒤나 다른 붙기로 넘어간 뒤에 끝난 붙기의 소켓은 쓰지 않고 닫는다.
    if (this.state === "stopped" || this.pending?.attempt !== attempt) {
      verified.socket.destroy();
      return;
    }
    this.pending = null;
    // keepalive가 없으면 조용히 사라진 감독의 연결이 닫히지 않아 다시 붙지 않는다. 켜지 못한 소켓은 link에 열지 않는다.
    // 아래 destroyed 확인이 이 호출 뒤에 온다. 이 뒤 이 소켓에 setKeepAlive를 다시 부르지 않는다(넣은 간격·횟수가 되돌아간다).
    if (!enableKeepAlive(verified.socket)) {
      verified.socket.destroy();
      this.emit({ kind: "connect_failed", attempt, reason: "keepalive_failed" });
      this.schedule();
      return;
    }
    // 돌려받기 전에 이미 끊긴 소켓이면 Wire가 close 사건을 놓쳤을 수 있다. link에 열지 않고 실패로 센다.
    if (verified.socket.destroyed) {
      verified.socket.destroy();
      this.emit({ kind: "connect_failed", attempt, reason: "tls_error" });
      this.schedule();
      return;
    }
    this.state = "open";
    const wire = new Wire(this, attempt, verified.socket, this.options.receive.maxQueuedBytes, verified.peerNotAfter, earliestOf(verified));
    this.current = wire;
    this.emit({ kind: "connected", attempt });
    // 만료를 지켜보지 못하는 연결, 받은 때 이미 정각이 지난 연결은 link에 열지 않는다(맞춤 요청도 싣지 않는다). 맞추지 못한 연결이라 실패로 센다.
    this.watchExpiry(wire);
    if (wire.closed) return;
    // link.open은 동기로 맞춤 요청을 싣는다. 소켓 사건은 그 뒤 차례에만 오므로 connection을 쥐기 전에 프레임이 오지 않는다.
    let connection: Connection;
    try {
      connection = this.options.link.open(wire);
    } catch {
      this.shut(wire, "open_failed");
      return;
    }
    wire.connection = connection;
    // 맞춤 요청을 싣다가 이 연결이 이미 닫혔으면 link 쪽도 닫아 대기값을 버린다.
    if (wire.closed) connection.close();
    else wire.follow();
  }

  private failed(attempt: number, error: unknown): void {
    if (this.state === "stopped" || this.pending?.attempt !== attempt) return;
    this.pending = null;
    const reason = error instanceof TlsConnectError ? error.failure.kind : "threw";
    this.emit({ kind: "connect_failed", attempt, reason });
    this.schedule();
  }

  // 그 연결의 끝. 한 연결에 한 번만 효과가 난다.
  shut(wire: Wire, reason: CloseReason): void {
    if (wire.closed) return;
    wire.closed = true;
    this.unwatchExpiry(wire);
    this.unwatchRenew(wire);
    wire.release();
    // 그 연결에서 받아 아직 쓰지 않은 값과, 그 연결에서 기다리던 take를 버린다.
    if (wire.connection !== null) {
      try {
        this.options.inbox.dropEpoch(wire.connection.epoch);
      } catch {
        // 우편함의 실패가 연결의 끝을 막지 않는다
      }
      try {
        this.options.briefs?.dropEpoch(wire.connection.epoch);
      } catch {
        // 위와 같다
      }
      try {
        this.options.bundles?.dropEpoch(wire.connection.epoch);
      } catch {
        // 위와 같다
      }
    }
    try {
      wire.connection?.close();
    } catch {
      // Connection.close는 Transport의 실패를 삼킨다. 여기까지 오면 그 연결은 이미 닫혔다
    }
    this.emit({ kind: "closed", attempt: wire.attempt, reason });
    if (this.current !== wire) return;
    this.current = null;
    this.schedule();
  }

  // 감독 인증서의 만료 정각에 그 연결을 닫는다. 깨어날 때마다 시계로 다시 재므로 타이머가 일찍 부르거나 남은 시간을 나눠 걸어도
  // 정각 전에는 닫지 않는다. 시계는 벽시계라 뒤로 가면 기다림이 그만큼 길어지고, 앞으로 뛰면 다음에 깰 때 닫는다.
  private watchExpiry(wire: Wire): void {
    if (wire.closed) return;
    let left: number;
    try {
      left = wire.peerNotAfter - this.options.expiry.now();
    } catch {
      return this.shut(wire, "expiry_unwatched");
    }
    if (Number.isNaN(left)) return this.shut(wire, "expiry_unwatched");
    if (!(left > 0)) return this.shut(wire, "peer_expired");
    const token: { handle: unknown } = { handle: undefined };
    wire.expiry = token;
    try {
      token.handle = this.options.expiry.timer.set(
        () => {
          if (wire.expiry !== token) return;
          wire.expiry = null;
          this.watchExpiry(wire);
        },
        Math.min(Math.ceil(left), TIMER_MAX_MS),
      );
    } catch {
      wire.expiry = null;
      this.shut(wire, "expiry_unwatched");
    }
  }

  private unwatchExpiry(wire: Wire): void {
    const watching = wire.expiry;
    if (watching === null) return;
    wire.expiry = null;
    try {
      this.options.expiry.timer.clear(watching.handle);
    } catch {
      // 표를 비웠으므로 늦게 불려도 아무 일이 없다
    }
  }

  // 맞춘 지금 연결에서 이른 만료까지 남은 기간을 재어 미리 다시 붙을지 정한다(D-209). 깰 때마다 시계로 다시 잰다.
  // 함정: 감독이 새 인증서를 아직 내지 않으면 다시 붙어도 같은 인증서라 같은 판단이 곧바로 다시 난다. 그래서 같은 인증서(renewed)에는
  // 단계마다 한 번만 붙고, 둘째 단계 뒤에는 만료 정각 닫기(watchExpiry)만 남는다. 자기 leaf가 이른 쪽이었고 새 leaf로 붙었으면
  // 이른 쪽의 지문과 시각이 바뀌어 처음부터 다시 잰다.
  // 시계·타이머가 실패하면 미리 붙지 않을 뿐 연결은 닫지 않는다: 만료 정각 닫기가 같은 시계로 따로 지킨다.
  private watchRenew(wire: Wire): void {
    if (this.options.renew === undefined || wire.closed || this.current !== wire) return;
    const { notAfter, fingerprint } = wire.earliest;
    const stage = this.renewed?.fingerprint === fingerprint ? this.renewed.stage : 0;
    if (stage === 2) return;
    let left: number;
    try {
      left = notAfter - this.options.expiry.now();
    } catch {
      return;
    }
    if (Number.isNaN(left)) return;
    let wait: number;
    if (left <= RENEW_FORCED_MS) return this.renewNow(wire, fingerprint, 2);
    if (stage === 0 && left <= RENEW_IDLE_MS) {
      if (!this.busy()) return this.renewNow(wire, fingerprint, 1);
      wait = Math.min(RENEW_RECHECK_MS, left - RENEW_FORCED_MS);
    } else wait = left - (stage === 0 ? RENEW_IDLE_MS : RENEW_FORCED_MS);
    const token: { handle: unknown } = { handle: undefined };
    wire.renew = token;
    try {
      token.handle = this.options.expiry.timer.set(
        () => {
          if (wire.renew !== token) return;
          wire.renew = null;
          this.watchRenew(wire);
        },
        Math.min(Math.ceil(wait), TIMER_MAX_MS),
      );
    } catch {
      wire.renew = null;
    }
  }

  private renewNow(wire: Wire, fingerprint: string, stage: 1 | 2): void {
    this.renewed = { fingerprint, stage };
    this.shut(wire, stage === 1 ? "renew_idle" : "renew_forced");
  }

  private busy(): boolean {
    try {
      return this.options.renew?.busy() !== false;
    } catch {
      return true;
    }
  }

  private unwatchRenew(wire: Wire): void {
    const watching = wire.renew;
    if (watching === null) return;
    wire.renew = null;
    try {
      this.options.expiry.timer.clear(watching.handle);
    } catch {
      // 표를 비웠으므로 늦게 불려도 아무 일이 없다
    }
  }

  // 받은 프레임 하나의 처리가 끝났다. 지금 연결이 맞춤을 끝냈으면 간격을 처음으로 되돌린다.
  // 처리 중에 그 연결이 닫혔으면(맞춤 처리 안의 hello·재전송이 encode_failed로 닫은 경우도) 되돌리지 않는다.
  received(wire: Wire): void {
    const connection = wire.connection;
    if (wire.closed || wire.synced || this.current !== wire || connection === null) return;
    if (!this.options.link.isCurrent(connection) || connection.state !== "synced") return;
    wire.synced = true;
    this.base = this.options.policy.initialDelayMs;
    this.emit({ kind: "synced", attempt: wire.attempt });
    this.watchRenew(wire);
  }

  // 자격 값 틀 하나. 그 연결이 맞춘 지금 연결이고 연결 번호가 link의 지금 번호와 같을 때만 우편함에 넘긴다.
  // 아니면 값을 0으로 채우고 false를 돌려준다(부르는 쪽이 그 연결을 닫는다).
  offer(wire: Wire, credential: DecodedCredential): boolean {
    const connection = wire.connection;
    if (connection === null || !this.accepts(wire, connection)) {
      credential.value.fill(0);
      return false;
    }
    try {
      this.options.inbox.offer(connection.epoch, credential);
    } catch {
      // 넘긴 뒤 값의 소유는 우편함에 있지만, 던졌으면 어디에 남았는지 모르므로 여기서도 지운다
      credential.value.fill(0);
    }
    return true;
  }

  // 이 실행기가 받는 틀의 종류만 받는 디코더. 받지 않는 종류는 그 연결을 닫는다.
  decoder(): { push(chunk: Uint8Array): WorkerDecodeStep; end(): WorkerDecodeStep } {
    const { values, briefs, bundles } = this.options;
    if (bundles !== undefined) return createWorkerFrameDecoder();
    return values !== undefined || briefs !== undefined ? createSessionFrameDecoder({ credential: true }) : createMixedFrameDecoder();
  }

  // 묶음의 조각 틀 하나. offer와 같은 조건이고 같은 뜻의 답이다.
  offerPiece(wire: Wire, piece: ArtifactPiece): boolean {
    const connection = wire.connection;
    if (connection === null || !this.accepts(wire, connection)) {
      piece.bytes.fill(0);
      return false;
    }
    try {
      this.options.bundles?.offer(connection.epoch, piece);
    } catch {
      piece.bytes.fill(0);
    }
    return true;
  }

  // 질문의 값 틀 하나. offer와 같은 조건이고 같은 뜻의 답이다. 이 연결이 질문을 받지 않으면 null이다(줄로 간다).
  offerBrief(wire: Wire, value: DecodedValue): boolean | null {
    const briefs = this.options.briefs;
    if (briefs === undefined) return null;
    const connection = wire.connection;
    if (connection === null || !this.accepts(wire, connection)) {
      value.value.fill(0);
      return false;
    }
    try {
      briefs.offer(connection.epoch, value);
    } catch {
      value.value.fill(0);
    }
    return true;
  }

  // 값 틀 하나. 자격 값과 같은 조건(맞춘 지금 연결, 같은 연결 번호)일 때만 넘기고, 아니면 0으로 채워 버린다. 연결은 닫지 않는다:
  // 값 틀에는 비밀이 없고, 메타 없이 온 값은 받는 쪽이 버린다(계약 session-io.md "구현이 지킬 것").
  offerValue(wire: Wire, value: DecodedValue): void {
    const connection = wire.connection;
    const sink = this.options.values;
    if (sink === undefined || connection === null || !this.accepts(wire, connection)) {
      value.value.fill(0);
      return;
    }
    try {
      sink.offer(connection.epoch, value);
    } catch {
      value.value.fill(0);
    }
  }

  // 주입받은 link의 조회가 던지면 받을 수 없는 것으로 본다. 던짐이 data 콜백 밖으로 나가면 값의 정리와 닫힘을 모두 건너뛴다.
  private accepts(wire: Wire, connection: Connection): boolean {
    if (wire.closed || !wire.synced || this.current !== wire) return false;
    try {
      return this.options.link.isCurrent(connection) && this.options.link.epoch() === connection.epoch;
    } catch {
      return false;
    }
  }

  private schedule(): void {
    if (this.state === "stopped") return;
    this.state = "waiting";
    const delayMs = this.nextDelay();
    const token: { handle: unknown } = { handle: undefined };
    this.retry = token;
    try {
      token.handle = this.options.timer.set(() => {
        if (this.retry !== token) return;
        this.retry = null;
        this.connect();
      }, delayMs);
    } catch {
      // 기다림을 걸지 못했다. 기다림 없이 붙지 않도록 더 붙지 않는다(phase는 waiting으로 남는다).
      this.retry = null;
      this.emit({ kind: "retry_unavailable" });
      return;
    }
    this.emit({ kind: "retry_scheduled", delayMs });
  }

  private nextDelay(): number {
    const { maxDelayMs, multiplier, jitterRatio } = this.options.policy;
    const base = this.base;
    this.base = Math.min(maxDelayMs, Math.ceil(base * multiplier));
    let r: number;
    try {
      r = this.options.random();
    } catch {
      r = 0;
    }
    if (!Number.isFinite(r) || r < 0 || r >= 1) r = 0;
    return Math.max(1, Math.round(base - base * jitterRatio * r));
  }
}

interface Earliest {
  readonly notAfter: number;
  readonly fingerprint: string;
}

// 같은 시각이면 감독 인증서를 고른다(어느 쪽이든 판단은 같고, 고르는 쪽이 늘 같아야 renewed의 지문이 이어진다).
function earliestOf(verified: VerifiedSupervisorConnection): Earliest {
  return verified.ownNotAfter < verified.peerNotAfter
    ? { notAfter: verified.ownNotAfter, fingerprint: `own:${verified.ownFingerprint}` }
    : { notAfter: verified.peerNotAfter, fingerprint: `peer:${verified.peerFingerprint}` };
}

// 연결 하나. link에 넘기는 Transport이고 그 소켓의 바이트를 다룬다.
class Wire implements Transport {
  closed = false;
  synced = false;
  connection: Connection | null = null;
  // 걸어 둔 만료 기다림. 타이머가 늦게 불러도 이 표가 같을 때만 다시 잰다.
  expiry: { readonly handle: unknown } | null = null;
  // 걸어 둔 미리 다시 붙기의 기다림. 위와 같다.
  renew: { readonly handle: unknown } | null = null;
  private readonly decoder: ReturnType<Socket["decoder"]>;
  // 받았지만 아직 넘기지 않은 틀(봉투는 receive, 값 틀은 values)과 그 바이트 수(접두 포함)의 합.
  private readonly queue: ({ readonly value: unknown; readonly bytes: number } | { readonly framed: DecodedValue; readonly bytes: number })[] = [];
  private queuedBytes = 0;
  private draining = false;

  constructor(
    private readonly owner: Socket,
    readonly attempt: number,
    private readonly socket: RawSocket,
    private readonly maxQueuedBytes: number,
    readonly peerNotAfter: number,
    // 감독 인증서와 자기 leaf 가운데 먼저 만료되는 쪽.
    readonly earliest: Earliest,
  ) {
    // tls-client가 핸드셰이크까지 건 error 처리는 한 번뿐이다. 붙은 뒤의 error가 처리 없이 던져지지 않게 바로 건다.
    socket.on("error", () => this.owner.shut(this, "socket_error"));
    socket.on("close", () => this.owner.shut(this, "socket_closed"));
    this.decoder = owner.decoder();
  }

  // 받은 바이트와 상대의 끝을 따라가기 시작한다. connection을 쥔 뒤에만 부른다.
  follow(): void {
    this.socket.on("data", (chunk: Uint8Array) => this.take(chunk));
    this.socket.on("end", () => {
      if (this.closed) return;
      const step = this.decoder.end();
      wipeCredentials(step.frames);
      this.owner.shut(this, step.rejected ?? "peer_ended");
    });
  }

  send(envelope: Envelope): void {
    if (this.closed) return;
    let bytes: Uint8Array;
    try {
      bytes = UTF8.encode(canonicalJson(envelope));
    } catch {
      return this.owner.shut(this, "encode_failed");
    }
    const frame = encodeFrame(bytes);
    if (!frame.ok) return this.owner.shut(this, "encode_failed");
    try {
      this.socket.write(frame.frame);
    } catch {
      this.owner.shut(this, "socket_error");
    }
  }

  // 틀 하나를 그대로 싣는다. 틀과 봉투의 차례는 부른 쪽이 정한다(세션의 tool_call 값은 메타 봉투 뒤, 결과 조각은 결과 봉투 앞).
  sendValue(frame: Uint8Array): void {
    if (this.closed) return;
    try {
      this.socket.write(frame);
    } catch {
      this.owner.shut(this, "socket_error");
    }
  }

  unsent(): number {
    return this.socket.writableLength;
  }

  // link가 이 연결을 닫는다.
  close(): void {
    this.owner.shut(this, "link_closed");
  }

  // 줄에 남은 틀은 버린다. 처리 중인 receive는 거둘 수 없지만 그 연결이 닫혔으므로 link가 결과를 버린다.
  // 모든 닫힘이 여기를 지나므로 디코더도 여기서 끝낸다. 상대의 끝 없이 닫히면(stop, link의 닫기, 오류) 조립 중이던 값이 디코더에
  // 남기 때문이다. end는 덜 온 값을 0으로 채우고 놓는다. 그 거절 이름은 쓰지 않는다(닫힘 이유는 이미 정해졌다).
  release(): void {
    for (const item of this.queue) if ("framed" in item) item.framed.value.fill(0);
    this.queue.length = 0;
    this.queuedBytes = 0;
    try {
      wipeCredentials(this.decoder.end().frames);
    } catch {
      // 디코더의 실패가 연결의 끝을 막지 않는다
    }
    try {
      this.socket.destroy();
    } catch {
      // 이미 닫혔다
    }
  }

  // 소켓의 data 조각. 디코더는 필요한 바이트를 자기 배열로 옮기고 조각을 붙잡지 않으므로(framing.ts의 MixedDecoder.push),
  // consume이 돌아오거나 던진 뒤 조각을 0으로 채운다. 그 사이 우편함의 offer가 불리므로 offer 안에서는 조각이 아직
  // 지워지지 않았다. 이 Wire가 그 조각의 유일한 소비자라서 지워도 된다. 닫힌 뒤 온 조각, 거절된 조각, 처리 중 던진
  // 조각도 같다.
  private take(chunk: Uint8Array): void {
    try {
      this.consume(chunk);
    } finally {
      chunk.fill(0);
    }
  }

  private consume(chunk: Uint8Array): void {
    if (this.closed) return;
    const step = this.decoder.push(chunk);
    if (step.rejected !== null) {
      // 거절과 함께 온 앞선 정상 값은 넘기지 않으므로 여기서 지운다(step을 기록하지 않는다).
      wipeCredentials(step.frames);
      return this.owner.shut(this, step.rejected);
    }
    for (const [i, frame] of step.frames.entries()) {
      if (frame.kind === "credential") {
        if (this.owner.offer(this, frame.credential)) continue;
        wipeCredentials(step.frames.slice(i + 1));
        return this.owner.shut(this, "credential_not_synced");
      }
      if (frame.kind === "artifact") {
        if (this.owner.offerPiece(this, frame.piece)) continue;
        wipeCredentials(step.frames.slice(i + 1));
        return this.owner.shut(this, "value_not_synced");
      }
      if (frame.kind === "value") {
        const taken = this.owner.offerBrief(this, frame.value);
        if (taken === true) continue;
        if (taken === false) {
          wipeCredentials(step.frames.slice(i + 1));
          return this.owner.shut(this, "value_not_synced");
        }
        const bytes = FRAME_PREFIX_BYTES + frame.value.value.length;
        this.queue.push({ framed: frame.value, bytes });
        this.queuedBytes += bytes;
        continue;
      }
      const bytes = FRAME_PREFIX_BYTES + frame.envelope.bytes.length;
      this.queue.push({ value: frame.envelope.value, bytes });
      this.queuedBytes += bytes;
    }
    // 읽기를 멈추지 않으므로 처리가 멈춘 동안 상대가 계속 보내면 여기서만 묶인다.
    if (this.queuedBytes > this.maxQueuedBytes) return this.owner.shut(this, "receive_backlog");
    if (this.queue.length > 0) void this.drain();
  }

  // 한 번에 하나, 받은 순서대로. 소켓 읽기는 멈추지 않는다(끝 알림이 앞 처리 뒤로 밀리지 않게).
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    while (!this.closed && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.queuedBytes -= next.bytes;
      if ("framed" in next) {
        this.owner.offerValue(this, next.framed);
        continue;
      }
      try {
        await this.connection!.receive(next.value);
      } catch {
        this.owner.shut(this, "receive_failed");
        break;
      }
      this.owner.received(this);
    }
    this.draining = false;
  }
}
