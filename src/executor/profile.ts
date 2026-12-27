// 역할 프로필과 띄우기 전 마지막 검사. 실행기는 프로필에 고정된 프로그램·argv·작업 폴더·환경 이름으로만 띄운다.
// 지시에서 명령·이미지·볼륨·argv·환경을 받지 않으므로 이 파일은 계약의 지시 타입을 import하지 않는다.
// 환경은 프로필에서 새로 만든다. 실행기 자신의 환경(process.env)을 읽거나 물려주지 않는다.
import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Role } from "../contract/v1/index.ts";

export const INPUT_FILES = ["bundle", "bundle_or_pull_request"] as const;
export type InputFile = (typeof INPUT_FILES)[number];

export interface RoleProfile {
  readonly role: Role;
  // hello와 task_start의 profile_revision과 대조하는 값.
  readonly revision: string;
  // 절대 경로. PATH로 찾지 않는다.
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  // 자격 밖의 고정 환경(이름 → 값). 띄운 프로그램이 받는 환경은 이것과 credentialEnv 하나뿐이다.
  readonly env: Readonly<Record<string, string>>;
  // 그 실행의 자격 값을 넣는 환경 이름 하나.
  readonly credentialEnv: string;
  // "brief"면 그 실행의 질문 바이트를 역할 프로그램의 stdin으로 넣는다. 질문을 받지 못하면 띄우지 않는다. 칸이 없으면 stdin을 열지 않고
  // 질문 틀도 받지 않는다.
  readonly stdin?: "brief";
  // "bytes"면 역할이 낸 결과 묶음을 감독에 나른다. 작성 역할(code_author)만 켤 수 있고, 칸이 없는 역할이 묶음을 내면 그 결과는 실패다.
  readonly artifact?: "bytes";
  // "bundle"이면 감독이 내려보낸 변경 묶음을 역할 컨테이너의 정한 파일(bundle-file.ts의 INPUT_FILE)에 써 둔 뒤 띄운다. 받지 못하면 띄우지
  // 않는다. "bundle_or_pull_request"는 거기에 더해 공개 PR 리뷰의 시작(지시의 subject)을 파일 없이 띄운다. 둘 다 리뷰 역할(pr_review)만, 부탁을 받는
  // 칸(stdin)과 함께만 켤 수 있다.
  readonly inputFile?: InputFile;
}

export class ProfileError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// 띄우기를 거절한 사유. 값(자격, 환경 값)은 담지 않는다.
export class LaunchRefused extends Error {
  constructor(readonly code: "env_not_allowed" | "credential_env_missing" | "credential_in_argv" | "credential_in_env" | "credential_unusable") {
    super(code);
  }
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const hasNul = (text: string) => text.includes("\0");

// 프로필을 검사하고 얼린다. 실행기가 뜰 때 한 번 부른다. 잘못된 프로필이면 실행기가 뜨지 않는다.
export function fixProfile(profile: RoleProfile): RoleProfile {
  if (!isAbsolute(profile.program) || !isAbsolute(profile.cwd)) throw new ProfileError("path_not_absolute");
  if ([profile.program, profile.cwd, ...profile.argv].some(hasNul)) throw new ProfileError("nul_in_profile");
  if (!ENV_NAME.test(profile.credentialEnv)) throw new ProfileError("credential_env_invalid");
  if (profile.stdin !== undefined && profile.stdin !== "brief") throw new ProfileError("stdin_invalid");
  if (profile.artifact !== undefined && (profile.artifact !== "bytes" || profile.role !== "code_author")) throw new ProfileError("artifact_invalid");
  if (profile.inputFile !== undefined && !inputFileFits(profile)) throw new ProfileError("input_file_invalid");
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(profile.env)) {
    if (!ENV_NAME.test(name) || name === profile.credentialEnv || typeof value !== "string" || hasNul(value)) throw new ProfileError("env_invalid");
    env[name] = value;
  }
  return Object.freeze({
    role: profile.role,
    revision: profile.revision,
    program: profile.program,
    argv: Object.freeze([...profile.argv]),
    cwd: profile.cwd,
    env: Object.freeze(env),
    credentialEnv: profile.credentialEnv,
    ...(profile.stdin === undefined ? {} : { stdin: profile.stdin }),
    ...(profile.artifact === undefined ? {} : { artifact: profile.artifact }),
    ...(profile.inputFile === undefined ? {} : { inputFile: profile.inputFile }),
  });
}

// 변경 묶음을 내려받는 칸이 이 프로필에 맞는가. 부탁(stdin) 없이는 어느 묶음을 볼지 역할이 알 수 없다. 기동 때 프로필 파일을 읽는 쪽도 이것으로 본다.
export function inputFileFits(profile: { readonly role?: unknown; readonly stdin?: unknown; readonly inputFile?: unknown }): boolean {
  return INPUT_FILES.some((name) => name === profile.inputFile) && profile.role === "pr_review" && profile.stdin === "brief";
}

// 자격 값은 지시에 없다. 그 실행의 값을 내어 주는 곳이 따로 있다(같은 연결의 자격 값 틀을 받는 우편함, credential-inbox.ts).
// 실행기는 받은 바이트의 SHA-256이 지시의 credential.digest와 같을 때만 쓴다.
export interface CredentialSource {
  // 없으면 null. 돌려준 바이트를 그대로 대조하고 쓴다(인코딩·줄바꿈을 바꾸지 않는다).
  // signal이 중단되면 요청을 거둔다. 실행기는 중단 뒤 늦게 온 값을 쓰지 않는다.
  take(runId: string, digest: string, signal: AbortSignal): Promise<Uint8Array | null>;
  // 그 실행이 끝났다(띄웠든 아니든). 그 실행을 위해 쥔 값을 버리고 0으로 채운다. 실행기는 실행이 끝날 때마다 한 번 부른다.
  // 선택인 까닭: 값을 쥐지 않는 구현은 할 일이 없다.
  forget?(runId: string): void;
}

// 정확한 바이트로 digest를 대조한다. digest 칸은 계약이 소문자 16진 64자로 묶는다.
export function credentialMatches(value: Uint8Array, digest: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(digest)) return false;
  const actual = createHash("sha256").update(value).digest();
  return timingSafeEqual(actual, Buffer.from(digest, "hex"));
}

// 환경 값은 글이라 바이트가 UTF-8로 그대로 오가야 같은 자격이다. 깨진 UTF-8, NUL, 빈 값이면 쓰지 않는다.
export function credentialText(value: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    return null;
  }
  if (text.length === 0 || hasNul(text)) return null;
  const back = new TextEncoder().encode(text);
  const same = back.length === value.length && back.every((byte, i) => byte === value[i]);
  back.fill(0);
  return same ? text : null;
}

export interface LaunchPlan {
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

// 띄울 계획은 프로필과 자격 값으로만 만든다.
export function launchPlan(profile: RoleProfile, credential: string): LaunchPlan {
  const env: Record<string, string> = { ...profile.env, [profile.credentialEnv]: credential };
  return { program: profile.program, argv: [...profile.argv], cwd: profile.cwd, env };
}

// 띄우기 직전의 검사. 환경 이름은 프로필의 이름과 자격 이름 하나뿐이고, 자격 값은 그 이름 하나에만 있어야 한다.
export function assertLaunchSafe(profile: RoleProfile, plan: LaunchPlan, credential: string): void {
  if (credential.length === 0) throw new LaunchRefused("credential_unusable");
  const allowed = new Set([...Object.keys(profile.env), profile.credentialEnv]);
  const names = Object.keys(plan.env);
  if (names.length !== allowed.size || names.some((name) => !allowed.has(name))) throw new LaunchRefused("env_not_allowed");
  if (plan.env[profile.credentialEnv] !== credential) throw new LaunchRefused("credential_env_missing");
  if ([plan.program, plan.cwd, ...plan.argv].some((part) => part.includes(credential))) throw new LaunchRefused("credential_in_argv");
  for (const [name, value] of Object.entries(plan.env)) {
    if (name !== profile.credentialEnv && value.includes(credential)) throw new LaunchRefused("credential_in_env");
  }
}
