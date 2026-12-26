// 역할에 맞는 자격(role-credential.ts): 배정이 적는 참조와 실행기에 보내는 값이 같은 것인지, 계정 파일의 진짜 값이 가짜를 받는 역할로 가지 않는지.
// 실제 조립에서 역할 프로그램이 받는 값은 test/e2e/author-roundtrip.test.ts와 diagnosis-roundtrip.test.ts가 본다.
import { expect, test } from "bun:test";
import { credentialMatches, credentialText } from "../../../src/executor/profile.ts";
import type { CredentialFiles, CredentialRefPolicy } from "../../../src/supervisor/accounts/credential-ref.ts";
import { borrowRoleCredential, roleCredentialPort } from "../../../src/supervisor/dispatch/role-credential.ts";
import { list, readText } from "../../files.ts";

const REAL = "real-value-of-the-account-file";
const POLICY: CredentialRefPolicy = { dir: "/accounts", keys: { subscription: "TOKEN" }, maxBytes: 4_096, revisionOf: () => "rev-1" };
const CHOICE = { account: "acct-a", method: "subscription" };

function rig(readable = true) {
  let reads = 0;
  const files: CredentialFiles = { read: async () => (reads++, readable ? { kind: "bytes", bytes: new TextEncoder().encode(REAL) } : { kind: "failed" }) };
  const port = roleCredentialPort(files, POLICY);
  return {
    reads: () => reads,
    async reference(role?: "diagnosis" | "code_author", method = "subscription") {
      const answer = await port.reference({ ...CHOICE, method, ...(role === undefined ? {} : { role }) });
      return answer.known ? answer.credential : null;
    },
    borrow: (role: string | null, digest: string) => borrowRoleCredential(files, POLICY, role, { ...CHOICE, digest }),
  };
}

test("작성 역할: 계정 파일을 읽지 못해도 참조와 값이 나오고, 둘은 실행기의 대조를 지나며, 파일은 한 번도 열지 않는다", async () => {
  const r = rig(false);
  const ref = (await r.reference("code_author"))!;
  expect(ref).toEqual({ ...CHOICE, method: "subscription", revision: "placeholder", digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  // 보낸 쪽이 값을 0으로 채운 뒤에도 다음 실행은 같은 값을 받는다.
  for (let i = 0; i < 2; i++) {
    const borrowed = await r.borrow("code_author", ref.digest);
    if (!borrowed.ok) throw new Error(borrowed.reason);
    expect(credentialMatches(borrowed.value, ref.digest)).toBe(true);
    // 역할 프로그램이 받는 꼴: 구독 토큰의 머리, API 키가 아님, 공백 없는 글(src/author/claude.ts).
    expect(credentialText(borrowed.value)).toMatch(/^sk-ant-oat01-[\x21-\x7e]{16,}$/);
    borrowed.value.fill(0);
  }
  expect(r.reads()).toBe(0);
});

test("진단과 세션: 계정 파일의 값 그대로다. 읽지 못하면 참조도 값도 없다", async () => {
  const r = rig();
  for (const [role, sent] of [["diagnosis", "diagnosis"], [undefined, null]] as const) {
    const ref = (await r.reference(role))!;
    expect(ref.revision).toBe("rev-1");
    const borrowed = await r.borrow(sent, ref.digest);
    expect(borrowed.ok && new TextDecoder().decode(borrowed.value)).toBe(REAL);
  }
  const broken = rig(false);
  expect(await broken.reference("diagnosis")).toBeNull();
  expect(await broken.borrow("diagnosis", "0".repeat(64))).toEqual({ ok: false, reason: "read_failed" });
});

test("진짜 값의 digest로 적힌 작성 실행, 표에 없는 역할, 구독이 아닌 방식에는 아무 값도 주지 않고 파일도 열지 않는다", async () => {
  const real = (await rig().reference("diagnosis"))!.digest;
  const r = rig();
  expect(await r.borrow("code_author", real)).toEqual({ ok: false, reason: "digest_mismatch" });
  for (const role of ["", "toString", "session"]) expect([role, await r.borrow(role, real)]).toEqual([role, { ok: false, reason: "policy_invalid" }]);
  expect(await r.reference("code_author", "api_key")).toBeNull();
  expect(r.reads()).toBe(0);
});

test("가짜 값의 어느 16자 조각도 이 저장소의 글에 없다: 작성 역할은 받은 자격의 16자 조각이 든 변경과 출력을 버린다", async () => {
  const r = rig();
  const borrowed = await r.borrow("code_author", (await r.reference("code_author"))!.digest);
  if (!borrowed.ok) throw new Error(borrowed.reason);
  const squash = (text: string) => text.replace(/[^A-Za-z0-9]/g, "");
  const token = squash(new TextDecoder().decode(borrowed.value));
  const files = [...(await list("src/**/*.{ts,md}")), ...(await list("test/**/*.ts")), "README.md", "AGENTS.md"];
  const texts = await Promise.all(files.map(async (file) => squash(await readText(file))));
  const pieces = Array.from({ length: token.length - 15 }, (_, at) => token.slice(at, at + 16));
  expect(files.length).toBeGreaterThan(200);
  expect(pieces.filter((piece) => texts.some((text) => text.includes(piece)))).toEqual([]);
});
