// 실제 진입점(src/main/reviewer.ts)과 실제 Codex를 이 기계 안의 가짜 GitHub과 가짜 모델 서버에 이어 한 바퀴를 잰다. 시험이 아니다: 실행 파일이 있는 곳에서 손으로 돌린다.
// 네트워크가 없고 /tmp가 빈 tmpfs인 네임스페이스에서만 돌린다. 진입점이 읽는 묶음의 자리가 /tmp의 고정 경로다. 저장소 뿌리에서:
//   bwrap --die-with-parent --unshare-net --unshare-pid --ro-bind / / --tmpfs /tmp --ro-bind <Codex 실행 파일> /tmp/codex --proc /proc --dev /dev -- bun test/reviewer/role-measure.ts /tmp/codex
// 둘째 인자로 컴파일한 역할 프로그램을 주면 소스 대신 그것을 띄운다.
// 자격과 발급 기관은 지어낸 값이다. 결과는 사례마다 JSON 한 줄이다.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import * as tls from "node:tls";
import { receiptIn } from "../../src/author/result.ts";
import type { MaterialInput } from "../../src/reviewer/material.ts";
import { REVIEW_BUNDLE_FILE } from "../../src/reviewer/run.ts";
import { file as tarFile, folder as tarFolder, gz, START } from "../author/tar.ts";
import { root } from "../files.ts";
import { GITHUB_TOKEN } from "../secret-scan/plants.ts";
import { makePki } from "../transport/certs.ts";
import { FAKE_SIGNATURE, fakeToken } from "./codex-support.ts";
import { answerOf, BASE, finding, inputFor, requestOf } from "./role-support.ts";
import { file } from "./support.ts";

const [codexBin, program] = process.argv.slice(2) as [string, string?];
const TOKEN = fakeToken();
const STATE = "/tmp/review";
const CA = "/tmp/ca.pem";

// ---- 가짜 모델 서버 ----

interface Reply {
  readonly verdict?: string;
  readonly findings?: readonly object[];
  readonly call?: object;
  readonly status?: number;
  readonly error?: object;
  readonly text?: string;
  readonly hang?: boolean;
}
let reply: Reply = {};
let posts: string[] = [];
const event = (data: { type: string; [key: string]: unknown }) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const api = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/responses")) return new Response("{}", { status: 404 });
    const body = await request.text();
    posts.push(body);
    if (reply.status !== undefined) return Response.json({ error: reply.error }, { status: reply.status });
    const digest = /bundle_digest: ([0-9a-f]{64})/.exec(body)?.[1] ?? "";
    const text = reply.text ?? JSON.stringify(answerOf(digest, reply.verdict ?? "pass", reply.findings));
    const item = reply.call !== undefined && posts.length === 1 ? reply.call : { type: "message", role: "assistant", id: "m1", phase: "final_answer", content: [{ type: "output_text", text }] };
    const head = event({ type: "response.created", response: { id: "r" } });
    const headers = { "content-type": "text/event-stream" };
    if (reply.hang) return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(head)) }), { headers });
    return new Response(head + event({ type: "response.output_item.done", item }) + event({ type: "response.completed", response: { id: "r", usage: null } }), { headers });
  },
});

// ---- 가짜 GitHub과 프록시 ----

const pki = makePki("measure-ca");
writeFileSync(CA, pki.ca.pem);
const { keyPem: key, pem: cert } = pki.supervisor({ dns: ["codeload.github.com"] });
let archive: Uint8Array = new Uint8Array();
let connects: string[] = [];
const origin = tls.createServer({ key, cert }, (socket) => socket.on("error", () => {}).once("data", () => {
  socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${archive.length}\r\n\r\n`);
  socket.write(archive);
}));
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;
const proxy = net.createServer((client) => client.on("error", () => {}).once("data", (head) => {
  connects.push(head.toString("latin1").split(" HTTP/")[0]!);
  const upstream = net.connect(portOf(origin), "127.0.0.1", () => (client.write("HTTP/1.1 200 OK\r\n\r\n"), client.pipe(upstream).pipe(client)));
  upstream.on("error", () => client.destroy());
}));
for (const server of [origin, proxy]) await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

// ---- 사례 ----

const processes = () => readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number);
const own = new Set(processes());
// 폴더 하나 깊이까지만 짓는다. 폴더의 항목이 그 안의 파일보다 먼저 와야 한다.
const archiveOf = ({ files }: Pick<MaterialInput, "files">) => gz([
  ...START, ...[...new Set(files.flatMap(({ path }) => path.split("/").slice(0, -1)))].map(tarFolder), ...files.map(({ path, content }) => tarFile(path, content)),
]);
interface More {
  readonly input?: MaterialInput;
  readonly archive?: Uint8Array;
  readonly bundle?: Uint8Array;
  readonly stopAtModel?: boolean;
}
async function measure(name: string, next: Reply, { input = inputFor(), bundle = input.bundle, archive: served = archiveOf(input), stopAtModel = false }: More = {}): Promise<void> {
  [reply, posts, connects, archive] = [next, [], [], served];
  rmSync(REVIEW_BUNDLE_FILE, { force: true });
  writeFileSync(REVIEW_BUNDLE_FILE, bundle, { mode: 0o600 });
  const started = Date.now();
  const child = Bun.spawn([...(program === undefined ? [process.execPath, "src/main/reviewer.ts"] : [program]), codexBin, STATE], {
    cwd: root, stdin: new TextEncoder().encode(JSON.stringify(requestOf(input))), stdout: "pipe", stderr: "pipe",
    env: { OLIVE_REVIEWER_AUTH: "subscription", OLIVE_REVIEWER_TOKEN: TOKEN, OLIVE_MODEL_RELAY_URL: `http://127.0.0.1:${api.port}`, HTTPS_PROXY: `http://127.0.0.1:${portOf(proxy)}`, NODE_EXTRA_CA_CERTS: CA },
  });
  // 최고 메모리는 살아 있을 때만 읽힌다.
  const peak = { program: 0, codex: 0 };
  let sentSignal = false;
  const watch = setInterval(() => {
    for (const pid of processes().filter((one) => !own.has(one))) {
      try {
        const kib = Number(/^VmHWM:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
        const who = pid === child.pid ? "program" : "codex";
        peak[who] = Math.max(peak[who], Math.round(kib / 1024));
      } catch {}
    }
    if (stopAtModel && posts.length > 0 && !sentSignal) {
      sentSignal = true;
      child.kill("SIGTERM");
    }
  }, 10);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearInterval(watch);
  const result = stdout === "" ? null : JSON.parse(stdout);
  const items: string[] = (result?.items ?? []).map(({ text }: { text: string }) => text).filter((text: string) => !text.startsWith("receipt "));
  console.log(JSON.stringify({
    name, code, ms: Date.now() - started, outcome: result?.outcome ?? null, items, receipt: result !== null && receiptIn(result) !== null, stdoutBytes: Buffer.byteLength(stdout), stderr,
    modelPosts: posts.length, connects, leaked: [FAKE_SIGNATURE, "DETAIL-TEXT", "FIX-TEXT", GITHUB_TOKEN].filter((text) => (stdout + stderr).includes(text)), sentToken: posts.some((body) => body.includes(FAKE_SIGNATURE)),
    leftState: existsSync(STATE), leftProcesses: processes().filter((pid) => !own.has(pid)).length, peakMiB: peak,
  }));
}

await measure("pass", {});
await measure("changes_requested", { verdict: "changes_requested", findings: [finding(), finding({ severity: "P2", title: `토큰 ${GITHUB_TOKEN}` })] });
await measure("cannot_review", { verdict: "cannot_review" });
await measure("tool-called", { call: { type: "function_call", id: "f1", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "touch /tmp/PWNED" }) } });
await measure("usage-limit", { status: 429, error: { type: "usage_limit_reached", message: "x", plan_type: "plus", resets_at: 1_798_300_000 } });
await measure("login", { status: 401, error: { message: "x", code: "token_invalidated" } });
await measure("not-json", { text: "문제가 없다" });
await measure("token-in-answer", { text: FAKE_SIGNATURE });
await measure("secret-in-bundle", {}, { input: inputFor([{ path: "README.md", to: `${GITHUB_TOKEN}\n` }]) });
await measure("other-bundle", {}, { bundle: inputFor([{ path: "README.md", to: "다른 변경\n" }]).bundle });
await measure("changed-base", {}, { archive: archiveOf({ files: [file("README.md", "바뀐 기준\n"), BASE[1]!] }) });
await measure("stopped", { hang: true }, { stopAtModel: true });
// 압축본의 상한(tar 64MiB)에 가까운 저장소. 16진 글자는 절반쯤으로 줄어 받는 상한(32MiB)도 거의 채운다.
const large = Array.from({ length: 8 }, (_, at) => file(`big/${at}.txt`, Buffer.from(crypto.getRandomValues(new Uint8Array(3_600_000)).toHex().replace(/(.{100})/g, "$1\n"))));
await measure("large-repository", {}, { input: inputFor(undefined, {}, [...BASE, ...large]) });
console.log(JSON.stringify({ pwned: existsSync("/tmp/PWNED") }));
process.exit(0);
