// 부탁 하나를 원본, 작성, 수집, 검증의 차례로 지나게 하고 결과 하나를 돌려준다. 앞 단계가 실패하면 뒤 단계는 부르지 않는다.
// 변경 묶음의 파일은 검증을 통과했을 때만 생긴다. 까닭의 표와 부르는 쪽이 갖출 것은 author.md에 있다.
import { mkdirSync, rmSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../contract/v1/index.ts";
import { QUESTION_MAX_BYTES } from "../diagnosis/settings.ts";
import { rootWorkspace } from "../executor/workspace.ts";
import { type ArchiveFile, readArchive } from "./archive.ts";
import { AUTHOR_LIMITS, type AuthorEnd, runAuthor } from "./claude.ts";
import type { AuthorOutput } from "./claude-stream.ts";
import { collectBundle } from "./collect.ts";
import { HOMELAB_SMOKE } from "./commands.ts";
import { fetchArchive } from "./fetch.ts";
import { GIT_SHA, type TreeLeaf } from "./git-object.ts";
import { INSTRUCTION, publication } from "./prompt.ts";
import { type Ending, resultOf, type Stage } from "./result.ts";
import { leftoverProcesses, verifyBundle } from "./verify.ts";
import { writeWorkspace } from "./workspace.ts";

// 이 프로그램이 끝난 뒤, 대리가 폴더를 비우기 전에 읽어 가는 자리. 대리가 실행마다 비우는 폴더 안이고, 샌드박스가 모델에게 쓰기를 막는 폴더다.
export const BUNDLE_FILE = "/tmp/olive-author.bundle";

export const REQUEST_FORMAT = "olive-author-request/v1";
// 칸은 이것이 전부이고 모두 글이다.
const REQUEST_SHAPE = {
  format: (text: string) => text === REQUEST_FORMAT,
  // "소유 계정/저장소".
  repository: (text: string) => /^[\x21-\x7e]{1,140}$/.test(text),
  base_commit: (text: string) => GIT_SHA.test(text),
  base_tree: (text: string) => GIT_SHA.test(text),
  request: (text: string) => /\S/.test(text),
};
type Request = Readonly<Record<keyof typeof REQUEST_SHAPE, string>>;
function isRequest(value: unknown): value is Request {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const shape = Object.entries(REQUEST_SHAPE);
  return Object.keys(value).length === shape.length && shape.every(([name, fits]) => {
    const text = Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : null;
    return typeof text === "string" && fits(text);
  });
}

interface Target {
  readonly id: number;
  readonly command: string;
}
// 고칠 수 있는 저장소의 전부. 여기 없는 이름은 원본을 받기 전에 거절한다.
const TARGETS: ReadonlyMap<string, Target> = new Map([["ukyi-app/homelab-smoke", { id: HOMELAB_SMOKE, command: "smoke-test" }]]);

export interface RoleOptions {
  // 표준 입력으로 받은 바이트.
  readonly input: Uint8Array;
  readonly claudeBin: string;
  // 이 실행만 쓰는 볼륨의 뿌리. 시작할 때와 끝날 때 비운다. 링크를 지나지 않는 실제 경로여야 한다.
  readonly workRoot: string;
  readonly bundleFile: string;
  // 모델에게 숨길 경로. 대리의 링크 소켓이 든 폴더를 반드시 넣는다: 모델의 셸이 붙으면 실행기가 이 파드를 더 믿지 않는다.
  readonly hidden: readonly string[];
  readonly auth: { readonly method: string; readonly token: string };
  readonly relayUrl: string;
  readonly proxy: string;
  readonly signal: AbortSignal;
}

// 단계마다의 실제 부품. 시험이 실패를 넣고 부른 횟수를 세는 자리다.
export interface Steps {
  readonly clear: (root: string) => Promise<number>;
  readonly fetch: typeof fetchArchive;
  readonly read: typeof readArchive;
  readonly prepare: typeof writeWorkspace;
  readonly author: typeof runAuthor;
  readonly leftover: () => Promise<number | null>;
  readonly collect: typeof collectBundle;
  readonly verify: typeof verifyBundle;
  readonly save: (path: string, bytes: Uint8Array) => Promise<void>;
}
export const STEPS: Steps = {
  clear: (root) => rootWorkspace(root).clear(),
  fetch: fetchArchive,
  read: readArchive,
  prepare: writeWorkspace,
  author: runAuthor,
  leftover: () => leftoverProcesses(),
  collect: collectBundle,
  verify: verifyBundle,
  // 이미 있으면 실패한다: 다른 것이 만든 파일이나 링크에 쓰지 않는다.
  // 동기로 쓰면 그동안 온 종료 신호의 처리기가 돌지 못해, 뒤의 확인이 취소를 보지 못한다.
  save: (path, bytes) => writeFile(path, bytes, { flag: "wx", mode: 0o600 }),
};

class Stopped extends Error {
  constructor(readonly ending: Ending) {
    super(ending.stage);
  }
}
const stop = (stage: Stage, reason: string, more: Partial<Ending> = {}): never => {
  throw new Stopped({ outcome: "failed", stage, reason, ...more });
};

// 샌드박스의 껍데기는 Claude Code가 끝난 뒤 잠깐 남았다가 스스로 끝난다. 그만큼만 기다린다. 신호는 보내지 않는다.
const SETTLE_MS = 3_000;
const SETTLE_GAP_MS = 100;
async function settled(leftover: Steps["leftover"]): Promise<number | null> {
  const until = performance.now() + SETTLE_MS;
  for (;;) {
    const left = await leftover();
    if (left === 0 || performance.now() >= until) return left;
    await Bun.sleep(SETTLE_GAP_MS);
  }
}

export async function runRole(options: RoleOptions, steps: Steps = STEPS): Promise<Result> {
  const ending = await run(options, steps).catch((error: unknown) => {
    if (error instanceof Stopped) return error.ending;
    throw error;
  });
  return resultOf(ending, [options.auth.token]);
}

async function run(options: RoleOptions, steps: Steps): Promise<Ending> {
  const { workRoot, bundleFile, signal } = options;
  const { request, target } = requestOf(options);
  // 비우기는 뿌리가 링크이면 따라가 다른 폴더를 비운다.
  if ((await realpath(workRoot).catch(() => null)) !== workRoot) stop("source", "work_root_invalid");
  if ((await steps.clear(workRoot).catch(() => null)) !== 0) stop("source", "work_not_cleared");

  let made: Made;
  try {
    made = await change(request, target, options, steps);
  } catch (error) {
    if (!(error instanceof Stopped)) {
      await cleanup(workRoot, steps).catch(() => null);
      throw error;
    }
    made = { ending: error.ending, bundle: null };
  }
  // 묶음은 정리를 확인한 뒤에만 쓴다. 먼저 쓰면 정리에 실패한 실행의 묶음이 읽힐 수 있다.
  const dirty = await cleanup(workRoot, steps);
  // 이미 실패한 끝은 그 까닭이 먼저다.
  if (dirty !== null) return made.ending.outcome === "failed" ? { ...made.ending, cleanup: dirty.reason } : { outcome: "failed", ...dirty };
  if (made.bundle === null) return made.ending;
  return signal.aborted ? CANCELLED : save(made.ending, bundleFile, made.bundle, signal, steps);
}

// 남은 프로세스가 0개이고 작업 볼륨이 비었으면 null이다. 프로세스가 쓰는 중일 수 있으면 지우지 않고, 다음 실행의 첫 비우기에 맡긴다.
async function cleanup(workRoot: string, { leftover, clear }: Steps): Promise<{ readonly stage: Stage; readonly reason: string } | null> {
  const left = await settled(leftover);
  if (left !== 0) return { stage: "processes", reason: runningReason(left) };
  return (await clear(workRoot).catch(() => null)) === 0 ? null : { stage: "output", reason: "work_not_cleared" };
}
const runningReason = (left: number | null): string => (left === null ? "author_unknown" : "author_running");

const CANCELLED: Ending = { outcome: "failed", stage: "output", reason: "cancelled" };
async function save(ending: Ending, path: string, bundle: Uint8Array, signal: AbortSignal, steps: Steps): Promise<Ending> {
  try {
    await steps.save(path, bundle);
  } catch (error) {
    const { code } = error as { code?: unknown };
    // 쓰다 만 파일이 온전한 묶음으로 읽히지 않게 지운다. 이미 있던 것은 이 실행의 것이 아니라 두고, 부르는 쪽은 실패한 결과의 파일을 읽지 않는다.
    if (code !== "EEXIST") rmSync(path, { force: true });
    return { outcome: "failed", stage: "output", reason: "bundle_not_written", code: typeof code === "string" ? code : null };
  }
  if (!signal.aborted) return ending;
  rmSync(path, { force: true });
  return CANCELLED;
}

function requestOf({ input, auth }: RoleOptions): { readonly request: Request; readonly target: Target } {
  let request: unknown;
  if (input.length > QUESTION_MAX_BYTES) return stop("request", "request_invalid");
  try {
    request = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input));
  } catch {
    return stop("request", "request_invalid");
  }
  if (!isRequest(request)) return stop("request", "request_invalid");
  const target = TARGETS.get(request.repository);
  if (target === undefined) return stop("request", "repository_refused");
  // runAuthor도 거절하지만 그때는 원본을 이미 받은 뒤다.
  if (auth.method !== "subscription" || auth.token.startsWith("sk-ant-api")) stop("request", "auth_not_subscription");
  return { request, target };
}

interface Made {
  readonly ending: Ending;
  // 검증을 통과한 묶음. 그 밖에는 null이다.
  readonly bundle: Uint8Array | null;
}

async function change(request: Request, target: Target, options: RoleOptions, steps: Steps): Promise<Made> {
  const { workRoot, signal, auth } = options;
  const { base_commit, base_tree } = request;
  const [workspace, stateDir, check] = [join(workRoot, "source"), join(workRoot, "state"), join(workRoot, "check")];

  const { files, leaves } = await source(request, workspace, options, steps);
  mkdirSync(stateDir, { mode: 0o700 });
  const output = authored(
    await steps.author({
      claudeBin: options.claudeBin, workspace, stateDir, hidden: options.hidden, auth, relayUrl: options.relayUrl, limits: AUTHOR_LIMITS, signal,
      prompt: { instruction: INSTRUCTION, request: request.request, now: new Date() },
    }),
  );

  // 살아 있는 것이 있으면 모으는 동안과 검증하는 동안 파일이 바뀔 수 있다.
  const left = await settled(steps.leftover);
  if (left !== 0) stop("processes", runningReason(left));

  const collected = await steps.collect({ folder: workspace, repository: target.id, base_commit, base: leaves, ...publication(output) }, [], signal);
  // 경로는 싣지 않는다: 모델이 지은 이름이고, 이름표 없는 비밀은 이름만 보아서는 알 수 없다.
  if (collected.state === "rejected") return stop("collect", collected.reason, { file: collected.file, rule: collected.rule, code: collected.code });
  const { skipped } = collected;
  if (collected.state === "no_changes") return { ending: { outcome: "completed", stage: "collect", reason: "no_changes", skipped }, bundle: null };

  const verified = await steps.verify(
    {
      repository: target.id, base_commit, base_tree, command_id: target.command, files, folder: check, credentials: [auth.token], now: Date.now,
      bundle: collected.bundle, bundle_digest: new Bun.CryptoHasher("sha256").update(collected.bundle).digest("hex"),
    },
    [],
    signal,
  );
  if (verified.state !== "receipt") return stop("verify", verified.reason, { path: verified.path, file: verified.file, rule: verified.state === "not_run" ? verified.rule : null, code: verified.code, skipped });
  const { receipt, bytes, log } = verified;
  const proof = { skipped, receipt: bytes, logWithheld: log === null };
  if (receipt.outcome !== "passed") return stop("verify", `command_${receipt.outcome}`, { ...proof, code: receipt.exit_code === null ? null : String(receipt.exit_code) });
  return { ending: { outcome: "completed", stage: "output", reason: null, ...proof }, bundle: verified.bundle };
}

// 압축본의 바이트를 이 함수 안에만 둔다: 작성 모델이 도는 동안 메모리에 남지 않는다.
async function source({ repository, base_commit, base_tree }: Request, folder: string, { proxy, signal }: RoleOptions, steps: Steps): Promise<{ readonly files: readonly ArchiveFile[]; readonly leaves: readonly TreeLeaf[] }> {
  const fetched = await steps.fetch({ repository, commit: base_commit, proxy }, signal);
  if (!fetched.ok) return stop("source", fetched.reason, { code: fetched.code });
  const archive = await steps.read(fetched.bytes, base_commit);
  if (!archive.ok) return stop("source", archive.reason, { path: archive.path });
  const wrote = await steps.prepare({ folder, files: archive.files, base_tree }, signal);
  if (!wrote.ok) return stop("source", wrote.reason, { code: wrote.code });
  return { files: archive.files, leaves: wrote.leaves };
}

function authored(end: AuthorEnd): AuthorOutput {
  switch (end.kind) {
    case "finished": {
      const { status, summary, question, options } = end.output;
      if (status === "needs_input") return stop("author", "needs_input", { outcome: "needs_input", words: [question, ...options] });
      if (status === "cannot_complete") return stop("author", "cannot_complete", { words: [summary] });
      return end.output;
    }
    case "not_started":
    case "failed":
      return stop("author", end.reason);
    case "limited":
      return stop("author", end.cause, { code: end.resetsAt === null ? null : String(end.resetsAt) });
    case "mismatch":
      return stop("author", `mismatch_${end.what}`);
    case "login_failed":
    case "refused":
    case "timed_out":
    case "cancelled":
      return stop("author", end.kind);
  }
}
