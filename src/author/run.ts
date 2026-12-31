// 부탁 하나를 원본, 작성, 수집, 검증의 차례로 지나게 하고 결과 하나를 돌려준다. 앞 단계가 실패하면 뒤 단계는 부르지 않는다.
// 변경 묶음의 파일은 검증을 통과했을 때만 생긴다. 까닭의 표와 부르는 쪽이 갖출 것은 author.md에 있다.
import { mkdirSync, rmSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type OnUsage, type RoleUsage, withRoleUsage } from "../claude/role-usage.ts";
import type { Result } from "../contract/v1/index.ts";
import { koreanMinute } from "../diagnosis/korean-time.ts";
import { QUESTION_MAX_BYTES } from "../diagnosis/settings.ts";
import { rootWorkspace } from "../executor/workspace.ts";
import { type ArchiveFile, readArchive } from "./archive.ts";
import { AUTHOR_LIMITS, type AuthorEnd, runAuthor } from "./claude.ts";
import type { AuthorOutput, Failure } from "./claude-stream.ts";
import { collectBundle } from "./collect.ts";
import { fetchArchive } from "./fetch.ts";
import type { TreeLeaf } from "./git-object.ts";
import { CARD_INSTRUCTION, INSTRUCTION, publication } from "./prompt.ts";
import { type AuthorRequest, readRequest, type Target, targetOf } from "./request.ts";
import { type Ending, resultOf, type Stage } from "./result.ts";
import type { AuthorSwitches } from "./switches.ts";
import { leftoverProcesses, verifyBundle } from "./verify.ts";
import { writeWorkspace } from "./workspace.ts";

export interface RoleOptions extends AuthorSwitches {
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
  // 검증이나 정리가 실패해도 이미 쓴 수는 남긴다.
  let usage: RoleUsage | null = null;
  const onUsage: OnUsage = (value) => { usage = value; };
  const ending = await run(options, steps, onUsage).catch((error: unknown) => {
    if (error instanceof Stopped) return error.ending;
    throw error;
  });
  return withRoleUsage(resultOf(ending, [options.auth.token]), usage);
}

async function run(options: RoleOptions, steps: Steps, onUsage: OnUsage): Promise<Ending> {
  const { workRoot, bundleFile, signal } = options;
  const { request, target } = requestOf(options);
  // 비우기는 뿌리가 링크이면 따라가 다른 폴더를 비운다.
  if ((await realpath(workRoot).catch(() => null)) !== workRoot) stop("source", "work_root_invalid");
  if ((await steps.clear(workRoot).catch(() => null)) !== 0) stop("source", "work_not_cleared");

  let made: Made;
  try {
    made = await change(request, target, options, steps, onUsage);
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

function requestOf({ input, auth }: RoleOptions): { readonly request: AuthorRequest; readonly target: Target } {
  const request = input.length > QUESTION_MAX_BYTES ? null : readRequest(input);
  if (request === null) return stop("request", "request_invalid");
  const target = targetOf(request.repository);
  if (target === null) return stop("request", "repository_refused");
  // runAuthor도 거절하지만 그때는 원본을 이미 받은 뒤다.
  if (auth.method !== "subscription" || auth.token.startsWith("sk-ant-api")) stop("request", "auth_not_subscription");
  return { request, target };
}

interface Made {
  readonly ending: Ending;
  // 검증을 통과한 묶음. 그 밖에는 null이다.
  readonly bundle: Uint8Array | null;
}

async function change(request: AuthorRequest, target: Target, options: RoleOptions, steps: Steps, onUsage: OnUsage): Promise<Made> {
  const { workRoot, signal, auth } = options;
  const { base_commit, base_tree } = request;
  const cardPaths = request.card_paths === "on";
  const [workspace, stateDir, check] = [join(workRoot, "source"), join(workRoot, "state"), join(workRoot, "check")];

  const { files, leaves } = await source(request, workspace, options, steps);
  mkdirSync(stateDir, { mode: 0o700 });
  const output = authored(
    await steps.author({
      claudeBin: options.claudeBin, workspace, stateDir, hidden: options.hidden, auth, relayUrl: options.relayUrl, limits: AUTHOR_LIMITS, signal, onUsage, stopTokens: options.stopTokens, gitNotes: options.gitNotes,
      prompt: { instruction: cardPaths ? CARD_INSTRUCTION : INSTRUCTION, request: request.request, now: new Date() },
    }),
  );

  // 살아 있는 것이 있으면 모으는 동안과 검증하는 동안 파일이 바뀔 수 있다.
  const left = await settled(steps.leftover);
  if (left !== 0) stop("processes", runningReason(left));

  const collected = await steps.collect({ folder: workspace, repository: target.id, base_commit, base: leaves, cardPaths, ...publication(output) }, [], signal);
  // 경로는 싣지 않는다: 모델이 지은 이름이고, 이름표 없는 비밀은 이름만 보아서는 알 수 없다.
  if (collected.state === "rejected") return stop("collect", collected.reason, { file: collected.file, rule: collected.rule, code: collected.code });
  const { skipped } = collected;
  if (collected.state === "no_changes") return { ending: { outcome: "completed", stage: "collect", reason: "no_changes", skipped }, bundle: null };

  const verified = await steps.verify(
    {
      repository: target.id, base_commit, base_tree, command_id: target.command, files, folder: check, credentials: [auth.token], now: Date.now, cardPaths,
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
async function source({ repository, base_commit, base_tree }: AuthorRequest, folder: string, { proxy, signal }: RoleOptions, steps: Steps): Promise<{ readonly files: readonly ArchiveFile[]; readonly leaves: readonly TreeLeaf[] }> {
  const fetched = await steps.fetch({ repository, commit: base_commit, proxy }, signal);
  if (!fetched.ok) return stop("source", fetched.reason, { code: fetched.code });
  const archive = await steps.read(fetched.bytes, base_commit);
  if (!archive.ok) return stop("source", archive.reason, { path: archive.path });
  const wrote = await steps.prepare({ folder, files: archive.files, base_tree }, signal);
  if (!wrote.ok) return stop("source", wrote.reason, { code: wrote.code });
  return { files: archive.files, leaves: wrote.leaves };
}

// 이름만으로는 무엇을 하면 되는지 모르는 끝의 한 줄. 상한의 숫자는 적지 않는다: 관리자가 정하는 값이고 답에 나갈 것이 아니다.
// 고치던 것이 지워졌다고 말하지 않는다: 정리보다 먼저 정하는 글이고, 정리에 실패한 끝에도 그대로 실린다.
const WHY: Partial<Record<Failure, string>> = {
  token_limit: "정해 둔 토큰 상한에 닿아 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요. 부탁을 더 작게 나눠 새로 부탁해 주세요.",
  usage_unknown: "쓴 토큰을 셀 수 없어 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요.",
};

const MINUTE_MS = 60_000;
// 도구가 준 풀리는 시각을 믿는 범위. 가장 긴 한도가 한 달이라, 더 멀면 단위가 바뀐 값으로 본다. 감독이 믿는 범위(src/supervisor/accounts/choose.ts)와
// 같은지는 시험이 대조한다.
const OPENS_WITHIN_MS = 32 * 24 * 60 * MINUTE_MS;

// 사용 한도로 멈춘 끝의 풀리는 때. resetsAt은 unix 초이고 now는 밀리초다. 모르거나 지났거나 너무 멀면 수도 글도 싣지 않는다: 수만 실으면 본체가 날짜로
// 셈해 말한다. 해를 적는다: 며칠 뒤에 풀리는 한도가 해를 넘길 수 있다. 분 아래는 올린다: 내리면 아직 풀리지 않은 때를 말한다.
export function opensAgain(resetsAt: number | null, now: number): Pick<Ending, "code" | "why"> {
  const at = resetsAt === null ? Number.NaN : resetsAt * 1000;
  if (!(at > now && at <= now + OPENS_WITHIN_MS)) return {};
  const when = `${koreanMinute(Math.ceil(at / MINUTE_MS) * MINUTE_MS)}(한국 시간)쯤`;
  return { code: String(resetsAt), why: `구독의 사용 한도에 걸려 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요. 한도는 ${when} 풀려요. 그 뒤에 새로 부탁해 주세요.` };
}

// 결제로 멈춘 끝에는 때를 싣지 않는다. 결제는 사람이 풀어야 하고, 함께 받은 resetsAt은 앞서 거절된 사용 한도의 것이라 그 한도는 이미 풀렸을 수 있다.
const BILLING_WHY = "구독의 결제 문제로 멈췄어요. 변경은 만들지 않았고 저장소는 그대로예요. 결제 문제를 풀기 전에는 다시 부탁해도 멈춰요.";

function authored(end: AuthorEnd): AuthorOutput {
  switch (end.kind) {
    case "finished": {
      const { status, summary, question, options } = end.output;
      if (status === "needs_input") return stop("author", "needs_input", { outcome: "needs_input", words: [question, ...options] });
      if (status === "cannot_complete") return stop("author", "cannot_complete", { words: [summary] });
      return end.output;
    }
    case "not_started":
      return stop("author", end.reason);
    case "failed":
      return stop("author", end.reason, { why: WHY[end.reason] });
    case "limited":
      return stop("author", end.cause, end.cause === "billing" ? { why: BILLING_WHY } : opensAgain(end.resetsAt, Date.now()));
    case "mismatch":
      return stop("author", `mismatch_${end.what}`);
    case "login_failed":
    case "refused":
    case "timed_out":
    case "cancelled":
      return stop("author", end.kind);
  }
}
