// R2에 두는 장부 사본의 객체 이름과 보관 판정(D-204·D-267). 올리기·지우기(upload.ts)와 시험이 이 파일 하나를 원천으로 쓴다.
//
// 사본 하나는 객체 둘이다.
//   ledger/<UTC 시각>-<snapshotId>.db    사본 바이트 그대로(SQLite 파일, D-268로 암호화 없음)
//   ledger/<UTC 시각>-<snapshotId>.json  짝 기록: 사본 기록의 식별(snapshotId·ledgerId·takenAt)과 bytes·sha256
// 시각은 감독이 사본을 뜬 때(머리의 takenAt)를 UTC "YYYYMMDDTHHMMSS.mmmZ"로 적는다. 폭이 고정이라 이름의 사전 순이 시각 순이다.
// snapshotId는 사본마다 새 UUID라 같은 날 다시 돌려도 앞 사본의 이름과 겹치지 않는다.
// 짝 기록은 사본을 되읽어 대조한 뒤에만 올린다. 그래서 짝 기록이 있는 사본만 온전한 사본이다(짝 없는 .db는 끊긴 실행이 남긴 것).
import type { CopyHeader } from "./wire.ts";

export const OBJECT_PREFIX = "ledger/";
export const MANIFEST_PROTOCOL = "olive-ledger-copy-object/1";
export const DAY_MS = 86_400_000;

const KEY = /^ledger\/(\d{8}T\d{6}\.\d{3}Z)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(db|json)$/;

export interface CopyKeys {
  // 확장자를 뺀 이름. 두 객체가 이 값을 함께 쓴다.
  readonly base: string;
  readonly copy: string;
  readonly manifest: string;
}

export type ParsedKey = { readonly base: string; readonly kind: "copy" | "manifest"; readonly takenAt: number };

// 0년~9999년 밖의 시각은 고정 폭 꼴이 아니라 null이다.
export function stampOf(ms: number): string | null {
  const date = new Date(ms);
  if (!Number.isSafeInteger(ms) || Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  if (!/^\d{4}-/.test(iso)) return null;
  return iso.replace(/[-:]/g, "");
}

export function copyKeys(header: Pick<CopyHeader, "takenAt" | "snapshotId">): CopyKeys | null {
  const stamp = stampOf(header.takenAt);
  if (stamp === null) return null;
  const base = `${OBJECT_PREFIX}${stamp}-${header.snapshotId}`;
  if (parseCopyKey(`${base}.db`) === null) return null;
  return { base, copy: `${base}.db`, manifest: `${base}.json` };
}

// 이 작업이 만든 이름 꼴의 객체만 값을 돌려준다. 다른 접두사·다른 확장자·없는 날짜(13월 등)는 null이다.
export function parseCopyKey(key: string): ParsedKey | null {
  const match = KEY.exec(key);
  if (match === null) return null;
  const stamp = match[1]!;
  const takenAt = Date.UTC(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(4, 6)) - 1,
    Number(stamp.slice(6, 8)),
    Number(stamp.slice(9, 11)),
    Number(stamp.slice(11, 13)),
    Number(stamp.slice(13, 15)),
    Number(stamp.slice(16, 19)),
  );
  // Date.UTC는 13월·32일을 다음 달로 넘겨 받는다. 되돌린 꼴이 같아야 실제 시각이다.
  if (stampOf(takenAt) !== stamp) return null;
  return { base: key.slice(0, key.lastIndexOf(".")), kind: match[3] === "db" ? "copy" : "manifest", takenAt };
}

// 짝 기록의 바이트. 복원 때 이 sha256으로 내려받은 사본을 대조한다(homelab 런북 olive-ledger.md 4절 2번).
export function manifestBytes(header: CopyHeader): Uint8Array {
  const { snapshotId, ledgerId, takenAt, bytes, sha256 } = header;
  return new TextEncoder().encode(`${JSON.stringify({ protocol: MANIFEST_PROTOCOL, snapshotId, ledgerId, takenAt, bytes, sha256 })}\n`);
}

export interface PrunePlan {
  // 지울 객체를 지울 차례대로. 같은 사본에서는 짝 기록이 사본보다 앞이다(중간에 멈춰도 짝 기록만 남는 사본이 생기지 않게).
  readonly groups: readonly (readonly string[])[];
  // 이 작업의 이름 꼴이고 남기는 사본 수(짝 기록 유무와 상관없이 이름 하나를 한 사본으로 센다).
  readonly kept: number;
}

// 지울 대상 판정. keys는 목록의 키 전부, keep은 이번에 올려 대조한 사본의 이름(base)이다.
// 남기는 것: 이 작업의 꼴이 아닌 키 전부, 이번 사본, 짝 기록이 있는 사본 가운데 가장 새 것(나이와 상관없이),
// 그리고 now - 이름의 시각이 retentionMs 이하인 사본. 나머지(retentionMs보다 오래된 사본·짝 없는 .db·사본 없는 짝 기록)를 지운다.
export function planPrune(keys: readonly string[], options: { readonly now: number; readonly retentionMs: number; readonly keep: string }): PrunePlan {
  const bases = new Map<string, { takenAt: number; kinds: Set<"copy" | "manifest"> }>();
  for (const key of keys) {
    const parsed = parseCopyKey(key);
    if (parsed === null) continue;
    const entry = bases.get(parsed.base) ?? { takenAt: parsed.takenAt, kinds: new Set() };
    entry.kinds.add(parsed.kind);
    bases.set(parsed.base, entry);
  }
  const complete = [...bases].filter(([, entry]) => entry.kinds.size === 2).map(([base]) => base);
  const newest = complete.length === 0 ? null : complete.reduce((a, b) => (a > b ? a : b));
  const groups: string[][] = [];
  let kept = 0;
  for (const [base, entry] of [...bases].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (base === options.keep || base === newest || options.now - entry.takenAt <= options.retentionMs) {
      kept += 1;
      continue;
    }
    const group: string[] = [];
    if (entry.kinds.has("manifest")) group.push(`${base}.json`);
    if (entry.kinds.has("copy")) group.push(`${base}.db`);
    groups.push(group);
  }
  return { groups, kept };
}
