// 작성 부탁의 꼴과 고칠 수 있는 저장소. 부탁을 짓는 감독, 읽는 역할 프로그램, 이름을 모델에게 보이는 연결기(src/session/tool-wire.ts)가 함께 가져온다.
// 본체의 실행 파일에도 들어가므로 샌드박스나 검증 명령의 코드를 가져오지 않는다.
import { GIT_SHA } from "./git-object.ts";

export const REQUEST_FORMAT = "olive-author-request/v1";
// 늘 있는 칸. 모든 칸은 글이다.
const REQUEST_SHAPE = {
  format: (text: string) => text === REQUEST_FORMAT,
  // "소유 계정/저장소".
  repository: (text: string) => /^[\x21-\x7e]{1,140}$/.test(text),
  base_commit: (text: string) => GIT_SHA.test(text),
  base_tree: (text: string) => GIT_SHA.test(text),
  request: (text: string) => /\S/.test(text),
};
// 확인 카드로 물을 보호 파일(protected-paths.json의 card_files)을 고쳐도 된다는 감독의 표시. 켠 감독만 싣고, 없으면 거절한다. 이 칸을 모르는
// 판의 역할은 부탁을 통째로 거절한다.
export interface CardPaths {
  readonly card_paths?: "on";
}
const CARD_SHAPE = { card_paths: (text: string) => text === "on" };
export type AuthorRequest = Readonly<Record<keyof typeof REQUEST_SHAPE, string>> & CardPaths;

// 감독이 보관한 묶음을 읽을 때의 cardPaths. 지금 스위치와 그 부탁의 표시가 모두 켜졌을 때만 참이다.
export const allowsCards = (isOn: boolean, request: CardPaths | null): boolean => isOn && request?.card_paths === "on";

function isRequest(value: unknown): value is AuthorRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const shape = Object.entries(Object.hasOwn(value, "card_paths") ? { ...REQUEST_SHAPE, ...CARD_SHAPE } : REQUEST_SHAPE);
  return Object.keys(value).length === shape.length && shape.every(([name, fits]) => {
    const text = Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : null;
    return typeof text === "string" && fits(text);
  });
}

// 꼴이 틀리면 null이다. 바이트의 상한은 부르는 쪽이 먼저 본다.
export function readRequest(bytes: Uint8Array): AuthorRequest | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    return isRequest(value) ? value : null;
  } catch {
    return null;
  }
}

// 부탁의 글. readRequest가 읽지 못할 글은 짓지 않고 null이다.
export function requestText({ repository, base_commit, base_tree, request, card_paths }: Omit<AuthorRequest, "format">): string | null {
  const value = { format: REQUEST_FORMAT, repository, base_commit, base_tree, request, ...(card_paths === undefined ? {} : { card_paths }) };
  return isRequest(value) ? JSON.stringify(value) : null;
}

export const HOMELAB_SMOKE = 1_434_841_571;
export interface Target {
  readonly repository: string;
  // GitHub의 숫자 ID.
  readonly id: number;
  // 검증 명령의 ID(commands.ts).
  readonly command: string;
}
// 고칠 수 있는 저장소의 전부. 열쇠는 모델이 고르는 이름이다. 여기 없는 저장소는 감독이 부탁하지 않고 역할 프로그램이 원본을 받기 전에 거절한다.
export const TARGETS = {
  "homelab-smoke": { repository: "ukyi-app/homelab-smoke", id: HOMELAB_SMOKE, command: "smoke-test" },
} as const satisfies Readonly<Record<string, Target>>;
export type TargetName = keyof typeof TARGETS;
export const TARGET_NAMES = Object.keys(TARGETS) as readonly TargetName[];
export const targetOf = (repository: string): Target | null => Object.values(TARGETS).find((target) => target.repository === repository) ?? null;
