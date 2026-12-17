// 감독 쪽 상호 TLS 수신. 클라이언트 인증서를 요구하고, ../../transport/tls-policy.ts의 판정을 통과한 연결만 위로 넘긴다.
// 실행기 쪽 모듈은 이 파일을 import하지 않는다(실행기는 듣지 않는다, D-55).
// 인증서·키·신뢰 묶음은 시작할 때와 replaceMaterial 때 바이트로 받는다. 파일을 읽는 것은 부르는 쪽(조립)의 일이다.
//
// 위로 넘기는 신원은 인증서가 증명한 배포 대상(네임스페이스·대상 id)까지다. 등록된 실행기가 아니다.
// 등록표 대조, 정지 세대 맞춤, hello, 점유는 뒤 작업이 이 연결 위에서 한다.
//
// 현관(D-66·D-68)도 같은 포트로 받고 인증서 신원으로 가른다. 갈래는 상대 leaf의 URI SAN이 주장하는 신원으로 고르고, 판정은 고른 갈래의
// 규칙 전부(체인·기간·용도·SAN 꼴·신원 종류)로 한다. 그래서 현관 인증서는 실행기 갈래(onConnection)에, 실행기 인증서는 현관 갈래에
// 들어가지 못한다. onFrontDoor가 없으면 현관 인증서도 실행기 판정으로 가서 identity_mismatch다.
// 현관 갈래는 판정 뒤 인증서의 네임스페이스를 배포 값 하나(frontDoorNamespace)와 대조하고, 다르면 identity_mismatch다. 발급 기관은 어느
// 네임스페이스의 요청에도 현관 꼴을 서명할 수 있어서(좁히는 것은 발급 규칙뿐) 실행기 쪽 등록표의 네임스페이스 대조와 같은 겹을 여기 둔다.
// 장부 사본 작업(D-266)도 같은 규칙이다: onLedgerCopy와 ledgerCopyNamespace가 함께 있을 때만 사본 작업 갈래를 열고, 없으면 사본 작업
// 인증서는 실행기 판정으로 가서 identity_mismatch다(기본 꺼짐).
import * as tls from "node:tls";
import {
  type MaterialRejectReason,
  type PeerRejectReason,
  type RawTlsMaterial,
  type TlsDeploymentIdentity,
  type TlsMaterial,
  TlsMaterialError,
  type TrustAnchors,
  checkPeer,
  parseIdentityUri,
  prepareMaterial,
  readPeerCertificate,
} from "../../transport/tls-policy.ts";

export interface TlsServerOptions {
  // 듣는 주소와 포트. 0이면 빈 포트를 고른다.
  readonly host: string;
  readonly port: number;
  readonly material: RawTlsMaterial;
  readonly now: () => number;
  // 판정을 통과한 연결만 온다.
  readonly onConnection: (connection: CertifiedExecutorConnection) => void;
  // 현관 판정을 통과하고 네임스페이스가 frontDoorNamespace인 연결만 온다. 없으면 현관을 받지 않는다.
  readonly onFrontDoor?: (connection: CertifiedFrontDoorConnection) => void;
  // 받을 현관의 네임스페이스 하나(배포 값, 조립이 넣는다). onFrontDoor와 짝이다: 둘 중 하나만 있거나 네임스페이스 이름 꼴이 아니면
  // 시작하지 않는다(TypeError). 대조는 받는 쪽(onFrontDoor)에 넘기기 전에 하므로, 다른 네임스페이스의 현관 꼴 인증서는 인사 전 연결을
  // 밀어내지 못한다.
  readonly frontDoorNamespace?: string;
  // 사본 작업 판정을 통과하고 네임스페이스가 ledgerCopyNamespace인 연결만 온다. 없으면 사본 작업을 받지 않는다.
  readonly onLedgerCopy?: (connection: CertifiedLedgerCopyConnection) => void;
  // 받을 사본 작업의 네임스페이스 하나(배포 값). onLedgerCopy와 짝이고 규칙은 frontDoorNamespace와 같다.
  readonly ledgerCopyNamespace?: string;
  // 핸드셰이크 뒤 판정에서 버린 연결의 사유(기록용). 핸드셰이크 자체에서 끊긴 것은 tlsClientError로만 보인다.
  readonly onRejected?: (reason: ServerRejectReason) => void;
}

// 인증서가 증명한 실행기 배포 대상과 그 연결. 등록된 실행기라는 뜻이 아니다.
export interface CertifiedExecutorConnection {
  readonly socket: tls.TLSSocket;
  readonly executor: Extract<TlsDeploymentIdentity, { kind: "executor" }>;
  // 상대 인증서의 만료 시각. TLS는 맺은 연결의 기간을 다시 보지 않으므로 이 시각에 닫는 것은 받는 쪽(server.ts)의 일이다.
  readonly peerNotAfter: number;
  // 상대 leaf의 DER. 신뢰 묶음이 바뀌면 받는 쪽(server.ts)이 맺은 연결을 새 묶음으로 다시 판정하는 데 쓴다.
  readonly peerCertificate: Uint8Array;
}

// 인증서가 증명한 현관과 그 연결. 기간·leaf의 쓰임은 CertifiedExecutorConnection과 같다(닫는 것은 받는 쪽, frontdoor-socket.ts의 일).
export interface CertifiedFrontDoorConnection {
  readonly socket: tls.TLSSocket;
  readonly frontDoor: Extract<TlsDeploymentIdentity, { kind: "front_door" }>;
  readonly peerNotAfter: number;
  readonly peerCertificate: Uint8Array;
}

// 인증서가 증명한 장부 사본 작업과 그 연결. 연결은 사본 하나를 보내는 동안만 살아 있어 만료·재료 교체 뒤 다시 판정하지 않는다
// (받는 쪽, ledger-copy-socket.ts의 전송 기한이 그 길이를 묶는다).
export interface CertifiedLedgerCopyConnection {
  readonly socket: tls.TLSSocket;
  readonly ledgerCopy: Extract<TlsDeploymentIdentity, { kind: "ledger_copy" }>;
}

export type ServerRejectReason = PeerRejectReason | "no_material";

// replaceMaterial이 재료를 바꾸지 않은 까닭. 어느 쪽이든 TLS 문맥과 받아들이기 판정의 재료는 둘 다 옛 것 그대로다.
export type MaterialSwapRefusal =
  | MaterialRejectReason
  // 판정은 통과했는데 런타임이 새 TLS 문맥을 만들지 못했다(setSecureContext가 던짐).
  | "context_failed"
  // 시계가 던졌거나 유한한 수가 아니다. 기간을 판정할 수 없다.
  | "clock_failed";

export type MaterialSwap =
  // 새 연결은 이 재료로 맺고 판정한다. trust는 맺은 연결을 다시 판정할 새 신뢰 묶음이다.
  | { readonly kind: "replaced"; readonly trust: TrustAnchors; readonly notAfter: number }
  // 세 바이트가 지금 재료와 글자까지 같다. 아무것도 하지 않았다.
  | { readonly kind: "unchanged" }
  | { readonly kind: "rejected"; readonly reason: MaterialSwapRefusal }
  // close() 뒤다.
  | { readonly kind: "closed" };

export interface TlsServer {
  readonly port: number;
  // 새 재료를 판정해 맞으면 TLS 문맥과 받아들이기 판정의 재료를 같은 동기 구간에서 함께 바꾼다. 맞지 않으면 둘 다 옛 것이다.
  // 맺은 연결은 건드리지 않는다(다시 판정은 받는 쪽의 일). 동기다.
  replaceMaterial(material: RawTlsMaterial): MaterialSwap;
  close(): Promise<void>;
}

export async function startTlsServer(options: TlsServerOptions): Promise<TlsServer> {
  const pair =
    frontDoorPairProblem(options.onFrontDoor !== undefined, options.frontDoorNamespace) ??
    ledgerCopyPairProblem(options.onLedgerCopy !== undefined, options.ledgerCopyNamespace);
  if (pair !== null) throw new TypeError(pair);
  const first = prepareMaterial(options.material, "supervisor", options.now());
  if (!first.ok) throw new TlsMaterialError(first.reason);
  const server = new Server(options, first.material);
  await server.listen();
  return server;
}

class Server implements TlsServer {
  // 핸드셰이크를 마친 연결 전부(위로 넘긴 것과 판정 중인 것). close()가 모두 닫는다.
  private readonly sockets = new Set<tls.TLSSocket>();
  private readonly server: tls.Server;
  private closed = false;
  // 받아들이기 판정(admit)이 보는 재료. TLS 문맥과 늘 같은 재료여야 한다: 바꾸는 자리는 replaceMaterial 하나다.
  private material: TlsMaterial;
  port = 0;

  constructor(
    private readonly options: TlsServerOptions,
    material: TlsMaterial,
  ) {
    this.material = material;
    this.server = tls.createServer(contextOptions(material));
    this.server.on("secureConnection", (socket) => this.admit(socket));
    // 핸드셰이크에서 끊긴 상대(인증서 없음, 다른 발급 기관, 반대 용도)는 여기로 온다. 위로 올라가지 않는다.
    this.server.on("tlsClientError", (_error, socket) => socket.destroy());
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port, this.options.host, () => {
        this.server.off("error", reject);
        const address = this.server.address();
        this.port = typeof address === "object" && address ? address.port : 0;
        resolve();
      });
    });
  }

  private admit(socket: tls.TLSSocket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const now = this.options.now();
    if (this.closed || this.material.notAfter <= now) return this.refuse(socket, "no_material");
    const leaf = rawOf(socket.getPeerCertificate());
    const peer = readPeerCertificate(socket.authorized, leaf, this.material.trust);
    const onFrontDoor = this.options.onFrontDoor;
    if (onFrontDoor !== undefined && claimsFrontDoor(peer.facts?.uris)) {
      const door = checkPeer(peer, { role: "front_door" }, now);
      if (!door.ok) return this.refuse(socket, door.reason);
      if (door.identity.kind !== "front_door") return this.refuse(socket, "identity_mismatch");
      if (door.identity.namespace !== this.options.frontDoorNamespace) return this.refuse(socket, "identity_mismatch");
      return onFrontDoor({ socket, frontDoor: door.identity, peerNotAfter: peer.facts!.notAfter, peerCertificate: leaf! });
    }
    const onLedgerCopy = this.options.onLedgerCopy;
    if (onLedgerCopy !== undefined && claims(peer.facts?.uris, "ledger_copy")) {
      const copy = checkPeer(peer, { role: "ledger_copy" }, now);
      if (!copy.ok) return this.refuse(socket, copy.reason);
      if (copy.identity.kind !== "ledger_copy") return this.refuse(socket, "identity_mismatch");
      if (copy.identity.namespace !== this.options.ledgerCopyNamespace) return this.refuse(socket, "identity_mismatch");
      return onLedgerCopy({ socket, ledgerCopy: copy.identity });
    }
    const verdict = checkPeer(peer, { role: "executor" }, now);
    if (!verdict.ok) return this.refuse(socket, verdict.reason);
    if (verdict.identity.kind !== "executor") return this.refuse(socket, "identity_mismatch");
    this.options.onConnection({ socket, executor: verdict.identity, peerNotAfter: peer.facts!.notAfter, peerCertificate: leaf! });
  }

  // 차례: 바이트 비교 → 시계 → 판정(prepareMaterial) → 새 TLS 문맥 → 받아들이기 재료. 마지막 둘 사이에 다른 일이 없다.
  // setSecureContext가 던지면 Bun 1.4.5는 옛 문맥을 그대로 두므로(실측) 받아들이기 재료도 옛 것으로 둔다. 문맥만 옛 것이고 재료만
  // 새 것(또는 그 반대)이면 상대는 한 재료로 맺고 이 서버는 다른 재료로 판정한다.
  // 바꾼 순간 진행 중이던 핸드셰이크는 옛 문맥으로 끝나도 admit이 새 신뢰 묶음으로 판정한다(빠진 발급 기관의 leaf는 chain_unverified).
  replaceMaterial(raw: RawTlsMaterial): MaterialSwap {
    if (this.closed) return { kind: "closed" };
    const current = this.material;
    if (raw.certificatePem === current.certificatePem && raw.privateKeyPem === current.privateKeyPem && raw.trustBundlePem === current.trustBundlePem) {
      return { kind: "unchanged" };
    }
    let now: number;
    try {
      now = this.options.now();
    } catch {
      return { kind: "rejected", reason: "clock_failed" };
    }
    // NaN은 기간 비교를 모두 통과시키므로 판정 전에 거른다.
    if (!Number.isFinite(now)) return { kind: "rejected", reason: "clock_failed" };
    const checked = prepareMaterial(raw, "supervisor", now);
    if (!checked.ok) return { kind: "rejected", reason: checked.reason };
    try {
      this.server.setSecureContext(contextOptions(checked.material));
    } catch {
      return { kind: "rejected", reason: "context_failed" };
    }
    this.material = checked.material;
    return { kind: "replaced", trust: checked.material.trust, notAfter: checked.material.notAfter };
  }

  private refuse(socket: tls.TLSSocket, reason: ServerRejectReason): void {
    socket.destroy();
    this.options.onRejected?.(reason);
  }

  close(): Promise<void> {
    this.closed = true;
    for (const socket of [...this.sockets]) socket.destroy();
    this.sockets.clear();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

// 시작과 교체가 같은 값을 넘긴다. 함정: Bun 1.4.5의 setSecureContext는 넘기지 않은 칸을 서버의 처음 값으로 두지 않는다.
// 인증서·키·묶음만 넘기면 TLS 1.2 연결을 받는다(실측). 그래서 요구·검증·판 하한을 교체 때도 함께 넘긴다.
function contextOptions(material: TlsMaterial): tls.TlsOptions {
  return {
    key: material.privateKeyPem,
    cert: material.certificatePem,
    ca: material.trustBundlePem,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
  };
}

// 현관 수신의 짝(받는 함수가 있는가, 기대 네임스페이스)을 본다. 맞으면 null, 아니면 까닭. 연결 서버(server.ts)도 시작 전에 같은 것을 본다.
// 네임스페이스 꼴은 신원 URI의 규칙 그대로다: 그 꼴이 아닌 값은 어떤 인증서와도 맞지 않아 현관을 영영 받지 못한다.
export function frontDoorPairProblem(enabled: boolean, namespace: unknown): string | null {
  if (!enabled) return namespace === undefined ? null : "frontDoorNamespace는 현관 수신과 함께만 준다";
  if (typeof namespace !== "string") return "현관 수신에는 frontDoorNamespace가 있어야 한다";
  const parsed = parseIdentityUri(`spiffe://olive.internal/ns/${namespace}/front-door`);
  if (parsed?.kind !== "front_door" || parsed.namespace !== namespace) return "frontDoorNamespace는 네임스페이스 이름(RFC 1123 label)이다";
  return null;
}

// 사본 작업 수신의 짝. 규칙은 frontDoorPairProblem과 같다. 진입점(main/supervisor.ts)도 환경 값을 이것으로 본다.
export function ledgerCopyPairProblem(enabled: boolean, namespace: unknown): string | null {
  if (!enabled) return namespace === undefined ? null : "ledgerCopyNamespace는 사본 작업 수신과 함께만 준다";
  if (typeof namespace !== "string") return "사본 작업 수신에는 ledgerCopyNamespace가 있어야 한다";
  const parsed = parseIdentityUri(`spiffe://olive.internal/ns/${namespace}/ledger-copy`);
  if (parsed?.kind !== "ledger_copy" || parsed.namespace !== namespace) return "ledgerCopyNamespace는 네임스페이스 이름(RFC 1123 label)이다";
  return null;
}

// URI SAN이 정확히 하나이고 현관 꼴인가. 갈래를 고르는 데만 쓴다: 이 주장은 판정 전이라 믿지 않고, 고른 갈래의 checkPeer가 모두 다시 본다.
function claimsFrontDoor(uris: readonly string[] | undefined): boolean {
  return claims(uris, "front_door");
}

function claims(uris: readonly string[] | undefined, kind: TlsDeploymentIdentity["kind"]): boolean {
  return uris !== undefined && uris.length === 1 && parseIdentityUri(uris[0]!)?.kind === kind;
}

function rawOf(cert: tls.PeerCertificate | object | null | undefined): Uint8Array | undefined {
  const raw = (cert as { raw?: Uint8Array } | null | undefined)?.raw;
  return raw && raw.length > 0 ? new Uint8Array(raw) : undefined;
}
