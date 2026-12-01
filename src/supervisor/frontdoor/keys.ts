// 실제 현관 링크의 키 포트 둘(D-200): 현관의 효과 서명 공개 키(frontDoorKey)와 감독의 v2 효과 서명(seal). 진입점이 한 번 읽은 PEM 글을
// 받아 여기서 KeyObject로 바꾸고, 그 객체는 이 모듈의 닫힘 안에만 둔다(내보내지 않는다). 감독 v1 서명 키(runtime/signer.ts)와 같은 꼴이다.
//
// 함정: 감독의 v2 서명 키는 v1 서명 키(runtime/signer.ts)와 따로인 새 키다(D-200의 "현관용·감독용 효과 서명 키 쌍"). 이 모듈은 둘이
// 같은지 보지 않는다(v1 키를 받지 않는다). 같은 키를 넣지 않는 것은 키를 만들고 넣는 쪽(차트 짝)의 일이다.
// 함정: 두 포트는 this에 기대지 않는 함수다. 조립(runtime/boot.ts)은 부르지 않고 링크에 그대로 넘긴다.
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { type Envelope, FRONTDOOR_CONTRACT, type SealInput } from "../../contract/v2/index.ts";

export type FrontDoorKeyName = "frontDoorKey" | "seal";
export type FrontDoorKeyProblem = "unreadable" | "not_public" | "not_private" | "not_ed25519";

export class FrontDoorKeyError extends Error {
  constructor(
    readonly key: FrontDoorKeyName,
    readonly reason: FrontDoorKeyProblem,
  ) {
    super(`현관 링크의 키 ${key}를 쓸 수 없다(${reason})`);
    this.name = "FrontDoorKeyError";
  }
}

export interface FrontDoorKeys {
  readonly seal: (input: SealInput) => Envelope;
  readonly frontDoorKey: () => KeyObject;
}

// 공개 키 파일은 공개 키 PEM 하나만 받는다. 함정: createPublicKey는 개인 키 PEM도 받아 공개 키를 꺼내므로, 꼴을 따로 보지 않으면
// 차트 값(공개 자리)에 개인 키를 둔 실수가 조용히 통과한다. 꼴은 앞뒤 공백을 뗀 글에 건다: 개인 키(createPrivateKey)와 v1 서명 키는
// 앞뒤 빈 줄을 받아 주므로, 여기서만 거절하면 Helm 블록 끝의 빈 줄 같은 값이 "공개 자리에 개인 키"로 읽혀 원인 찾기를 잘못 이끈다.
const PUBLIC_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/;

// 키의 꼴을 기동 때 한 번 본다. 틀린 키로 뜨면 현관의 모든 봉투가 서명 불일치로 거절되거나 감독의 답이 현관에서 거절되어,
// 붙어 있는데 아무것도 되지 않는 상태가 조용히 남는다.
export function createFrontDoorKeys(frontDoorKeyPem: string, sealKeyPem: string): FrontDoorKeys {
  let frontKey: KeyObject;
  try {
    frontKey = createPublicKey(frontDoorKeyPem);
  } catch {
    throw new FrontDoorKeyError("frontDoorKey", "unreadable");
  }
  if (!PUBLIC_KEY_PEM.test(frontDoorKeyPem.trim())) throw new FrontDoorKeyError("frontDoorKey", "not_public");
  if (frontKey.asymmetricKeyType !== "ed25519") throw new FrontDoorKeyError("frontDoorKey", "not_ed25519");
  let sealKey: KeyObject;
  try {
    sealKey = createPrivateKey(sealKeyPem);
  } catch {
    throw new FrontDoorKeyError("seal", "unreadable");
  }
  if (sealKey.type !== "private") throw new FrontDoorKeyError("seal", "not_private");
  if (sealKey.asymmetricKeyType !== "ed25519") throw new FrontDoorKeyError("seal", "not_ed25519");
  return {
    seal: (input) => FRONTDOOR_CONTRACT.seal(input, sealKey),
    frontDoorKey: () => frontKey,
  };
}
