// 리뷰 실행의 시험과 측정이 함께 쓰는 지어낸 자격.
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export const FAKE_SIGNATURE = "bm90LWEtcmVhbC1zaWduYXR1cmUtMDEyMzQ1Njc4OQ";

export function fakeToken(claims: object = {}): string {
  const auth = { chatgpt_account_id: "acct", chatgpt_plan_type: "plus", chatgpt_user_id: "user" };
  return `${part({ alg: "RS256", typ: "JWT" })}.${part({ exp: Math.floor(Date.now() / 1000) + 86_400, "https://api.openai.com/auth": auth, ...claims })}.${FAKE_SIGNATURE}`;
}
