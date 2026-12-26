// 리뷰어에게 넘기기 전의 비밀 검사(src/reviewer/outgoing.ts). 묶음에 대한 판정은 작성 역할의 검증과 사례마다 견준다.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveFile } from "../../src/author/archive.ts";
import { readBundle } from "../../src/author/bundle.ts";
import { commandTable } from "../../src/author/commands.ts";
import { verifyBundle } from "../../src/author/verify.ts";
import type { MaterialInput } from "../../src/reviewer/material.ts";
import { secretGoingOut } from "../../src/reviewer/outgoing.ts";
import { AWS_KEY, EMAIL, GITHUB_TOKEN, PRIVATE_KEY } from "../secret-scan/plants.ts";
import { type Change, file, inputOf, REPOSITORY, sha256 } from "./support.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "review-out-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PASSWORD = `password=${"Winter-harbor"}-42`;
const BASE: readonly ArchiveFile[] = [file("src/a.ts", `const a = 1;\n${PASSWORD}\n끝\n`), file("old.bin", new Uint8Array([0xff, 0xfe, 0x0a])), file("latin.txt", Buffer.concat([Buffer.from(PASSWORD), Buffer.from([0xff, 0x0a])])), file(`names/${EMAIL}`, "x\n")];

const outgoing = (input: MaterialInput) => {
  const bundle = readBundle(input.bundle, [], REPOSITORY);
  if (!bundle.ok) throw new Error(bundle.reason);
  return secretGoingOut(input.request, bundle, input.files);
};

// ---- 작성 역할의 검증 ----

const tool = join(root, "tool");
writeFileSync(tool, "tool");
const commands = commandTable([[REPOSITORY, "unit", { argv: [tool, "test"], cwd: ".", timeoutMs: 20_000, outputBytes: 1_000, scratchBytes: 4_194_304, env: {}, toolchain: { path: tool, sha256: sha256("tool") } }]]);
const bwrap = join(root, "bwrap");
writeFileSync(bwrap, `#!/bin/sh\nprintf payload-start >&4; read -r answer <&4; exec 4>&-; echo '{ "exit-code": 0 }' >&3; exit 0\n`);
chmodSync(bwrap, 0o755);
const proc = join(root, "proc");
for (const [pid, ppid] of process.pid === 1 ? [[1, 0]] : [[1, 0], [process.pid, 1]]) {
  mkdirSync(join(proc, String(pid)), { recursive: true });
  writeFileSync(join(proc, String(pid), "status"), `Name:\tx\nState:\tS (sleeping)\nPPid:\t${ppid}\nNSpid:\t${pid}\nThreads:\t1\n`);
  writeFileSync(join(proc, String(pid), "mountinfo"), "1 1 0:1 / /proc rw,relatime - proc proc rw\n");
}
symlinkSync(String(process.pid), join(proc, "self"));
let made = 0;
async function verified(input: MaterialInput) {
  const { repository, base_commit, base_tree, bundle_digest, files, bundle } = input;
  const answer = await verifyBundle(
    { repository, base_commit, base_tree, bundle_digest, files, bundle, command_id: "unit", folder: join(root, String(made++)), credentials: ["role-credential-Qm4Zt8Wv2L"], now: () => 1 },
    [], new AbortController().signal, { commands, proc, sandbox: { bwrap, drainMs: 200 } },
  );
  if (answer.state === "receipt") return null;
  return { reason: answer.reason, code: answer.code, file: answer.file };
}

type Case = readonly [string, readonly Change[], { title?: string; body?: string }, { reason: string; code: string; file: number | null } | null];
const CASES: readonly Case[] = [
  ["깨끗한 변경", [{ path: "src/a.ts", to: "const a = 2;\n" }], {}, null],
  ["제목", [{ path: "b.ts", to: "x\n" }], { title: `fix: ${GITHUB_TOKEN}` }, { reason: "secret_in_title", code: "credential", file: null }],
  ["본문", [{ path: "b.ts", to: "x\n" }], { body: `왜\n${EMAIL}\n` }, { reason: "secret_in_body", code: "email", file: null }],
  ["새 이름", [{ path: "b.ts", to: "x\n" }, { path: `k/${AWS_KEY}`, to: "x\n" }], {}, { reason: "secret_in_path", code: "credential", file: 2 }],
  ["이미 있던 이름", [{ path: `names/${EMAIL}`, to: "y\n" }], {}, null],
  ["새 파일의 토큰", [{ path: "b.ts", to: "x\n" }, { path: "c.ts", to: `const k = "${GITHUB_TOKEN}";\n` }], {}, { reason: "secret_in_file", code: "credential", file: 2 }],
  ["개인 키", [{ path: "b.txt", to: `${PRIVATE_KEY}\n` }], {}, { reason: "secret_in_file", code: "credential", file: 1 }],
  ["기준에 있던 줄", [{ path: "src/a.ts", to: `const a = 2;\n${PASSWORD}\n끝\n` }, { path: "b.ts", to: `${PASSWORD}\n` }], {}, null],
  ["기준에 있던 줄과, 보이지 않는 글자만 든 새 줄", [{ path: "src/a.ts", to: `const a = 1;\n${PASSWORD}\n끝\u200b말\n` }], {}, null],
  ["기준에 있던 줄을 고친 값", [{ path: "src/a.ts", to: `const a = 1;\n${PASSWORD}7\n끝\n` }], {}, { reason: "secret_in_file", code: "assignment", file: 1 }],
  // 글자로 풀어 견주면 틀린 바이트가 대체 글자와 같아져 새 줄이 기준에 있던 줄로 보인다.
  ["기준은 틀린 UTF-8, 새 줄은 대체 글자", [{ path: "b.ts", to: `${PASSWORD}\ufffd\n` }], {}, { reason: "secret_in_file", code: "assignment", file: 1 }],
  ["보이지 않는 글자로 끊은 토큰", [{ path: "b.ts", to: `${GITHUB_TOKEN.slice(0, 9)}\u200b${GITHUB_TOKEN.slice(9)}\n` }], {}, { reason: "secret_in_file", code: "credential", file: 1 }],
  ["지운 파일", [{ path: "src/a.ts", to: null }], {}, null],
];

test.each(CASES)("리뷰 전 비밀 검사(%s): 판정이 작성 역할의 검증과 같다", async (_, changes, more, expected) => {
  const input = inputOf(BASE, changes, more);
  expect<unknown>(outgoing(input)).toEqual(expected);
  expect<unknown>(await verified(input)).toEqual(expected);
}, 20_000);

test("리뷰 전 비밀 검사: 부탁의 글도 본다. 작성 역할의 검증은 부탁을 보지 않는다", async () => {
  const input = inputOf(BASE, [{ path: "b.ts", to: "x\n" }], { request: `이 토큰으로 고쳐 줘: ${GITHUB_TOKEN}` });
  expect(outgoing(input)).toEqual({ reason: "secret_in_request", code: "credential", file: null });
  expect(await verified(input)).toBeNull();
});
