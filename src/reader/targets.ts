// 격리 읽기가 읽을 수 있는 저장소의 전부. 열쇠는 부탁이 고르는 이름이고, 전체 이름과 번호는 여기서만 정한다.
// 읽는 권한과 고치는 권한은 다르다. 읽기만 할 저장소는 여기에만 더하고 작성의 표(src/author/request.ts의 TARGETS)에는 더하지 않는다.
// 더하기 전에 공개 저장소인지와 숫자 ID를 확인한다.
import { TARGETS } from "../author/request.ts";

export interface ReadTarget {
  // "소유 계정/저장소".
  readonly repository: string;
  // GitHub의 숫자 ID.
  readonly id: number;
}
const smoke = TARGETS["homelab-smoke"];
export const READ_TARGETS = {
  "homelab-smoke": { repository: smoke.repository, id: smoke.id },
} as const satisfies Readonly<Record<string, ReadTarget>>;
export type ReadTargetName = keyof typeof READ_TARGETS;
export const READ_TARGET_NAMES = Object.keys(READ_TARGETS) as readonly ReadTargetName[];
