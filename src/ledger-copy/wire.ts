// 감독과 장부 사본 작업(src/main/ledger-copy.ts) 사이의 바이트 꼴(D-266). 두 끝이 같은 이미지에 들어 이 파일 하나가 양쪽의 원천이다.
// 계약 판(src/contract/)이 아니다: 사본 작업에는 서명 키가 없고 신원은 상호 TLS의 사본 작업 URI 하나다(transport/tls-policy.ts).
//
// 한 연결에 사본 하나다.
//   작업 → 감독: 요청 한 줄 {"protocol":"olive-ledger-copy/1"} + "\n". 줄 뒤에 다른 바이트를 보내지 않는다.
//   감독 → 작업: 머리 한 줄. 거절이면 {"protocol",ok:false,reason} 뒤에 닫는다. 성공이면 {"protocol",ok:true,snapshotId,ledgerId,takenAt,bytes,sha256}
//   뒤에 정확히 bytes 바이트의 사본(SQLite 파일 그대로)을 보내고 닫는다.
// 머리·요청 줄은 LINE_MAX_BYTES 안에서 "\n"으로 끝나야 하고, JSON 파서로 읽어 칸 이름·꼴을 모두 본다.

export const LEDGER_COPY_PROTOCOL = "olive-ledger-copy/1";

// 내보낼 사본의 상한(장부 createSnapshot·snapshotImage의 maxBytes). [가정] 감독 메모리 상한(차트 0.75GB)에 장부 크기의 세 벌이 함께 들어가도록
// 잡은 값이다. 실측 장부 크기가 쌓이면 다시 본다. 받는 쪽도 이 값을 넘는 머리를 받지 않는다.
export const LEDGER_COPY_MAX_BYTES = 128 * 1024 * 1024;

export const LINE_MAX_BYTES = 1_024;

// 감독이 머리로 내는 거절. 장부의 사본 거절(SnapshotFailure 가운데 자리에 관한 둘을 뺀 것)에 수신 쪽 이름 둘을 더했다.
export const COPY_REFUSALS = [
  // 다른 사본 연결이 진행 중이다. 한 번에 하나만 낸다.
  "busy",
  // 요청 줄의 꼴이 틀렸거나 기한 안에 오지 않았다.
  "bad_request",
  "ledger_unwritable",
  "in_transaction",
  "snapshot_hold",
  "snapshot_unsupported",
  "too_large",
  "io",
] as const;
export type CopyRefusal = (typeof COPY_REFUSALS)[number];

export interface CopyHeader {
  readonly snapshotId: string;
  readonly ledgerId: string;
  readonly takenAt: number;
  readonly bytes: number;
  readonly sha256: string;
}

export type ParsedHeader = { readonly ok: true; readonly header: CopyHeader } | { readonly ok: false; readonly reason: CopyRefusal };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function encodeLine(value: object): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value)}\n`);
}

export const REQUEST_LINE = encodeLine({ protocol: LEDGER_COPY_PROTOCOL });

export function refusalLine(reason: CopyRefusal): Uint8Array {
  return encodeLine({ protocol: LEDGER_COPY_PROTOCOL, ok: false, reason });
}

export function headerLine(header: CopyHeader): Uint8Array {
  return encodeLine({ protocol: LEDGER_COPY_PROTOCOL, ok: true, ...header });
}

// 줄 하나(끝의 "\n" 뺀 바이트)를 JSON 객체로 읽는다. 칸 이름이 keys와 정확히 같지 않으면 null.
function objectOf(line: Uint8Array, keys: readonly string[]): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  if (own.length !== want.length || own.some((key, i) => key !== want[i])) return null;
  const record = value as Record<string, unknown>;
  return record.protocol === LEDGER_COPY_PROTOCOL ? record : null;
}

export function parseRequest(line: Uint8Array): boolean {
  return objectOf(line, ["protocol"]) !== null;
}

export function parseHeader(line: Uint8Array): ParsedHeader | null {
  const refused = objectOf(line, ["protocol", "ok", "reason"]);
  if (refused !== null) {
    const reason = refused.reason;
    if (refused.ok !== false || !(COPY_REFUSALS as readonly unknown[]).includes(reason)) return null;
    return { ok: false, reason: reason as CopyRefusal };
  }
  const v = objectOf(line, ["protocol", "ok", "snapshotId", "ledgerId", "takenAt", "bytes", "sha256"]);
  if (v === null || v.ok !== true) return null;
  const { snapshotId, ledgerId, takenAt, bytes, sha256 } = v;
  if (typeof snapshotId !== "string" || !UUID.test(snapshotId)) return null;
  if (typeof ledgerId !== "string" || !UUID.test(ledgerId)) return null;
  if (typeof takenAt !== "number" || !Number.isSafeInteger(takenAt) || takenAt <= 0) return null;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > LEDGER_COPY_MAX_BYTES) return null;
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) return null;
  return { ok: true, header: { snapshotId, ledgerId, takenAt, bytes, sha256 } };
}

// 받은 바이트에서 첫 줄을 자른다. 아직 "\n"이 없으면 more, 상한 안에 "\n"이 없으면 too_long.
export type LineCut = { readonly kind: "more" } | { readonly kind: "too_long" } | { readonly kind: "line"; readonly line: Uint8Array; readonly rest: Uint8Array };

export function cutLine(buffer: Uint8Array): LineCut {
  const end = buffer.indexOf(0x0a);
  if (end === -1) return buffer.length >= LINE_MAX_BYTES ? { kind: "too_long" } : { kind: "more" };
  if (end >= LINE_MAX_BYTES) return { kind: "too_long" };
  return { kind: "line", line: buffer.subarray(0, end), rest: buffer.subarray(end + 1) };
}
