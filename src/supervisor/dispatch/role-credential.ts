// 역할에 맞는 자격: 실행 줄에 적을 참조(배정이 묻는다)와 실행기에 보낼 값(자격 값 보내기가 묻는다). 실행기는 받은 값의 SHA-256이 시작 지시의
// digest와 같을 때만 쓰므로 둘을 이 파일에서 함께 만든다. 어느 역할이 가짜 값을 받는지는 roles/policy.ts의 credential 칸만 정한다.
import { createHash } from "node:crypto";
import type { CredentialRef } from "../../ledger/index.ts";
import { borrowCredentialValue, type CredentialBorrow, type CredentialFiles, type CredentialRefPolicy, credentialPort } from "../accounts/credential-ref.ts";
import { ROLE_POLICIES, type RoleCredential } from "../roles/policy.ts";
import type { CredentialPort } from "./ports.ts";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// 가짜 값. 역할 프로그램이 API 키의 꼴을 거절하므로 구독 토큰의 머리를 쓴다. 글자로 적지 않고 짓는 까닭은 둘이다: 공개 저장소의 비밀 검사가 진짜로 보지
// 않고, 작성 역할의 검사(자격의 16자 조각이 든 글을 거절한다)에 보통 글이 걸리지 않는다. 읽히는 낱말로 바꾸면 그 낱말이 든 변경이 거절된다.
const PLACEHOLDER = ["sk", "ant", "oat01", sha256("olive/placeholder-credential"), "fake"].join("-");
const PLACEHOLDER_REF = { method: "subscription", revision: "placeholder", digest: sha256(PLACEHOLDER) } as const;

// role이 null이면 역할이 없는 실행(세션)이다. 표에 없는 이름은 undefined다.
function credentialOf(role: string | null): RoleCredential | undefined {
  if (role === null) return "account";
  return Object.hasOwn(ROLE_POLICIES, role) ? ROLE_POLICIES[role as keyof typeof ROLE_POLICIES].credential : undefined;
}

// 가짜 값을 받는 역할에는 계정 파일을 열지 않는다. 그 역할의 모델 호출은 중계가 쥔 자격으로 나가, 감독의 파일이 읽히는지가 그 실행이 되는지를 말해 주지
// 않는다. 계정이 하나이고 구독인지는 배정(selectAccount)과 작성 부탁의 접수가 그대로 본다.
export function roleCredentialPort(files: CredentialFiles, policy: CredentialRefPolicy): CredentialPort {
  const account = credentialPort(files, policy);
  return {
    async reference(choice) {
      const kind = credentialOf(choice.role ?? null);
      if (kind === "account") return account.reference(choice);
      if (kind === undefined || choice.method !== PLACEHOLDER_REF.method) return { known: false };
      const credential: CredentialRef = Object.freeze({ account: choice.account, ...PLACEHOLDER_REF });
      return { known: true, credential };
    },
  };
}

// 돌려준 value는 부른 쪽이 0으로 채우므로 부를 때마다 새 바이트다.
export async function borrowRoleCredential(files: CredentialFiles, policy: CredentialRefPolicy, role: string | null, ref: Pick<CredentialRef, "account" | "method" | "digest">): Promise<CredentialBorrow> {
  const kind = credentialOf(role);
  if (kind === "account") return borrowCredentialValue(files, policy, ref);
  if (kind === undefined) return { ok: false, reason: "policy_invalid" };
  // 진짜 값의 digest로 배정된 실행에 가짜를 보내지도, 그 파일을 읽지도 않는다.
  if (ref.digest !== PLACEHOLDER_REF.digest) return { ok: false, reason: "digest_mismatch" };
  return { ok: true, value: new TextEncoder().encode(PLACEHOLDER) };
}
