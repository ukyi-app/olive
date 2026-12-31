// 부탁 하나로 변경 묶음 하나를 리뷰하고 결과 하나를 돌려준다. 앞 단계가 실패하면 뒤 단계는 부르지 않는다.
// 비밀이 보이면 리뷰어를 띄우지 않는다. 까닭의 표와 부르는 쪽이 갖출 것은 role.md에 있다.
import { statfsSync } from "node:fs";
import { mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type ArchiveFile, readArchive } from "../author/archive.ts";
import { type Bundle, readBundle } from "../author/bundle.ts";
import { COMMANDS, commandText } from "../author/commands.ts";
import { fetchArchive } from "../author/fetch.ts";
import { gitBlobSha, gitTreeSha, TreeError } from "../author/git-object.ts";
import { AUTHOR_MODEL } from "../author/model.ts";
import { targetOf } from "../author/request.ts";
import { leftoverProcesses } from "../author/verify.ts";
import { authProblem } from "../claude/ask.ts";
import { echoesCredential } from "../claude/credential-echo.ts";
import { type OnUsage, type RoleUsage, withRoleUsage } from "../claude/role-usage.ts";
import type { Result } from "../contract/v1/index.ts";
import { readBundleFile } from "../executor/bundle-file.ts";
import { rootWorkspace, TERMINATION_LOG } from "../executor/workspace.ts";
import { type ReviewStop, runReview } from "./claude.ts";
import { type Material, makeMaterial } from "./material.ts";
import { isSameModel, REVIEWER } from "./model.ts";
import { secretGoingOut } from "./outgoing.ts";
import { type PullRequest, readPullRequest } from "./pull-request.ts";
import { isPullEnding, type PullEnding, pullResultOf, textsIn } from "./pull-result.ts";
import { reviewPull } from "./pull-run.ts";
import { readReviewRequest, type ReviewRequest } from "./request.ts";
import { type Ending, resultOf, type Stage, titlesIn } from "./result.ts";
import { settleReview } from "./review.ts";

// 대리가 이 프로그램을 띄우기 전에 묶음을 써 두는 자리. 대리가 실행마다 비우는 작업 공간의 바로 아래다.
export const REVIEW_BUNDLE_FILE = "/tmp/olive-review.bundle";

export interface RoleOptions {
  // 표준 입력으로 받은 바이트.
  readonly input: Uint8Array;
  readonly bundleFile: string;
  readonly claudeBin: string;
  // 이 실행이 새로 만들 폴더. 끝날 때 지운다. Claude Code가 제 설정 폴더에 무엇을 적는지는 이 프로그램이 정하지 못하고 강제로 끝나면 지우지도 못해, 부모가 메모리 파일 시스템이어야 한다.
  readonly stateDir: string;
  readonly auth: { readonly method: string; readonly token: string };
  readonly relayUrl: string;
  readonly proxy: string;
  readonly signal: AbortSignal;
}

// 단계마다의 실제 부품. 시험이 실패를 넣고 부른 횟수를 세는 자리다.
export interface Steps {
  // 작성 역할의 모델. 리뷰하는 모델과 같으면 시작하지 않는다.
  readonly authorModel: () => string;
  readonly isMemory: (path: string) => boolean;
  readonly open: (path: string) => ReturnType<typeof readBundleFile>;
  readonly download: typeof fetchArchive;
  readonly unpack: typeof readArchive;
  readonly review: typeof runReview;
  readonly leftover: () => Promise<number | null>;
  // 폴더를 통째로 지우고 종료 메시지 파일을 비운다. 하나라도 못 하면 던진다.
  readonly remove: (folder: string) => Promise<void>;
}

const TMPFS = 0x01021994;
export const STEPS: Steps = {
  authorModel: () => AUTHOR_MODEL,
  isMemory: (path) => statfsSync(path).type === TMPFS,
  open: (path) => readBundleFile(path),
  download: fetchArchive,
  unpack: readArchive,
  review: runReview,
  leftover: () => leftoverProcesses(),
  remove: (folder) => removeState(folder),
};

export async function removeState(folder: string, terminationLog: string = TERMINATION_LOG): Promise<void> {
  let left: number;
  try {
    // 권한을 뺀 폴더도 지운다.
    left = await rootWorkspace(folder, terminationLog).clear();
  } finally {
    await rmdir(folder);
  }
  // 종료 메시지 파일의 글은 폴더가 지워져도 남고, 남은 수로만 드러난다.
  if (left !== 0) throw new Error("state_left");
}

class Stopped extends Error {
  constructor(readonly ending: Ending) {
    super(ending.stage);
  }
}
const stop = (stage: Stage, reason: string, more: Partial<Ending> = {}): never => {
  throw new Stopped({ outcome: "failed", stage, reason, ...more });
};
const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
};

type RunOptions = RoleOptions & { readonly onUsage: OnUsage };

export async function runRole(options: RoleOptions, steps: Steps = STEPS): Promise<Result> {
  let usage: RoleUsage | null = null;
  const onUsage: OnUsage = (value) => { usage = value; };
  const ending = await run({ ...options, onUsage }, steps).catch((error: unknown) => {
    if (error instanceof Stopped) return error.ending;
    throw error;
  });
  return withRoleUsage(isPullEnding(ending) ? pullResultOf(ending) : resultOf(ending), usage);
}

async function run(options: RunOptions, steps: Steps): Promise<Ending | PullEnding> {
  const request = requestOf(options, steps);
  await makeState(options.stateDir, steps);
  let ending: Ending | PullEnding;
  try {
    ending = "number" in request ? await pullReviewed(request, options, steps) : await reviewed(request, options, steps);
    if (echoesInResult(ending, options.auth.token)) stop("reviewer", "credential_in_answer" satisfies ReviewStop, { reviewer: ending.reviewer });
  } catch (error) {
    if (!(error instanceof Stopped)) {
      await cleanup(options.stateDir, steps).catch(() => null);
      throw error;
    }
    ending = error.ending;
  }
  const dirty = await cleanup(options.stateDir, steps);
  // 영수증은 정리까지 끝난 실행의 것만 낸다. 이미 실패한 끝은 그 까닭이 먼저다.
  if (dirty !== null) return ending.reviewed === undefined ? { ...ending, cleanup: dirty.reason } : { outcome: "failed", ...dirty };
  return options.signal.aborted && ending.reviewed !== undefined ? { outcome: "failed", stage: "output", reason: "cancelled" } : ending;
}

// 답의 글에서는 다른 칸이 사이에 끼어 떨어져 있던 자격의 조각이, 글만 골라 싣는 결과에서는 이어질 수 있다. 결과를 지어 실린 차례대로 다시 본다.
function echoesInResult(ending: Ending | PullEnding, token: string): boolean {
  const shown = isPullEnding(ending) ? textsIn(pullResultOf(ending)) : [titlesIn(resultOf(ending))];
  return shown.some((texts) => echoesCredential(texts, token));
}

interface Request extends ReviewRequest {
  // GitHub의 숫자 ID.
  readonly target: number;
  // 감독이 자체 리뷰를 맡기기 전에 이 묶음의 통과 영수증을 확인한 검증 명령(src/supervisor/scheduler/author-result.ts).
  readonly verified: string;
}

function requestOf({ input, auth }: RoleOptions, { authorModel }: Steps): Request | PullRequest {
  const pull = readPullRequest(input);
  const request = pull.ok ? pull : pull.reason === "kind_unknown" ? selfRequestOf(input) : stop("request", "request_invalid");
  if (isSameModel(REVIEWER.model, authorModel())) return stop("request", "same_model");
  const problem = authProblem(auth);
  return problem === null ? request : stop("request", problem);
}

function selfRequestOf(input: Uint8Array): Request {
  const read = readReviewRequest(input);
  if (!read.ok) return stop("request", read.reason === "kind_unknown" ? "kind_unknown" : "request_invalid");
  // 작성 역할이 고칠 수 있는 저장소만 리뷰한다.
  const target = targetOf(read.repository);
  const command = target === null ? null : COMMANDS.find(target.id, target.command);
  return target === null || command === null ? stop("request", "repository_refused") : { ...read, target: target.id, verified: commandText(command) };
}

async function makeState(folder: string, { isMemory }: Steps): Promise<void> {
  const parent = dirname(folder);
  if (resolve(folder) !== folder || (await realpath(parent).catch(() => null)) !== parent) stop("state", "state_dir_invalid");
  if (!isMemory(parent)) stop("state", "state_not_memory");
  try {
    // 이미 있으면 실패한다: 앞 실행이 남긴 설정이나 자격을 물려받지 않는다.
    await mkdir(folder, { mode: 0o700 });
  } catch (error) {
    stop("state", codeOf(error) === "EEXIST" ? "state_dir_exists" : "state_dir_failed", { code: codeOf(error) });
  }
}

// 리뷰어의 후손은 리뷰어가 끝난 뒤 잠깐 남을 수 있다. 그만큼만 기다린다. 신호는 보내지 않는다.
const SETTLE_MS = 3_000;
const SETTLE_GAP_MS = 100;

// 남은 프로세스가 0개이고 폴더와 종료 메시지 파일을 비웠으면 null이다. 쓰는 중일 수 있으면 지우지 않고, 대리의 비우기에 맡긴다.
async function cleanup(folder: string, { leftover, remove }: Steps): Promise<{ readonly stage: Stage; readonly reason: string } | null> {
  const until = performance.now() + SETTLE_MS;
  let left = await leftover();
  while (left !== 0 && performance.now() < until) {
    await Bun.sleep(SETTLE_GAP_MS);
    left = await leftover();
  }
  if (left !== 0) return { stage: "processes", reason: left === null ? "reviewer_unknown" : "reviewer_running" };
  try {
    await remove(folder);
    return null;
  } catch {
    return { stage: "output", reason: "state_not_cleared" };
  }
}

async function reviewed(request: Request, options: RunOptions, steps: Steps): Promise<Ending> {
  const material = await materialOf(request, options, steps);
  const { answer, reviewer } = await ask(material.bytes, options, steps);
  const settled = settleReview({ state: "finished", result: answer }, material, reviewer, Date.now());
  if (settled.state !== "receipt") return stop("review", settled.reason, { reviewer });
  const { receipt, bytes, review } = settled;
  return {
    outcome: receipt.verdict === "cannot_review" ? "failed" : "completed",
    stage: "output",
    reason: receipt.verdict === "pass" ? null : receipt.verdict,
    reviewer,
    reviewed: { receipt, bytes, findings: review.findings, paths: [...material.changed.keys()] },
  };
}

// 저장소를 허락하는 것은 부탁한 쪽이다. 여기서는 부탁의 두 트리와 같은 소스인지만 본다.
const pullReviewed = (request: PullRequest, options: RunOptions, steps: Steps): Promise<Ending | PullEnding> =>
  reviewPull(request, {
    source: (base_commit, base_tree) => source({ repository: request.repository, base_commit, base_tree }, options, steps),
    ask: (material) => ask(material, options, steps),
  });

// 리뷰어를 한 번 부른다. 답이 없으면 멈춘다.
async function ask(material: Uint8Array, { claudeBin, stateDir, auth, relayUrl, signal, onUsage }: RunOptions, steps: Steps) {
  // 실행 틀은 없는 폴더만 받아 스스로 만든다. stateDir은 makeState가 이미 만들었다.
  const end = await steps.review({ claudeBin, material, stateDir: join(stateDir, "claude"), auth, relayUrl, signal, onUsage });
  if (end.kind === "answered") return { answer: end.answer, reviewer: REVIEWER };
  // 결제에는 때를 싣지 않는다: 결제는 사람이 풀어야 하고, 함께 받은 때는 앞서 거절된 사용 한도의 것이다.
  const resetsAt = end.reason === "rate_limit" ? end.resetsAt : null;
  return stop("reviewer", end.reason, { reviewer: REVIEWER, code: resetsAt === null ? null : String(resetsAt) });
}

// 원본과 묶음의 바이트를 이 함수 안에만 둔다: 리뷰어가 도는 동안 메모리에 남지 않는다.
async function materialOf(request: Request, options: RoleOptions, steps: Steps): Promise<Material> {
  const { bytes, bundle } = bundleOf(request, options.bundleFile, steps);
  const files = await source(request, options, steps);
  const secret = secretGoingOut(request.request, bundle, files);
  if (secret !== null) return stop("secrets", secret.reason, { file: secret.file, code: secret.code });
  const { target: repository, base_commit, base_tree, bundle_digest, verified } = request;
  const cardPaths = request.card_paths === "on";
  const made = makeMaterial({ repository, base_commit, base_tree, bundle_digest, request: request.request, verified, files, bundle: bytes, cardPaths }, []);
  return made.ok ? made.material : stop("material", made.reason);
}

function bundleOf({ target, base_commit, base_tree, bundle_digest, card_paths }: Request, path: string, { open }: Steps): { readonly bytes: Uint8Array; readonly bundle: Bundle } {
  const bytes = open(path);
  if (typeof bytes === "string") return stop("bundle", bytes === "none" ? "bundle_missing" : `bundle_${bytes}`);
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== bundle_digest) return stop("bundle", "bundle_digest_mismatch");
  const bundle = readBundle(bytes, [], target, card_paths === "on");
  if (!bundle.ok) return stop("bundle", bundle.reason, { file: bundle.file, rule: bundle.rule });
  if (bundle.head.base_commit !== base_commit) return stop("bundle", "base_commit_mismatch");
  if (bundle.head.base_tree !== base_tree) return stop("bundle", "base_tree_mismatch");
  return { bytes, bundle };
}

async function source({ repository, base_commit, base_tree }: Pick<Request, "repository" | "base_commit" | "base_tree">, { proxy, signal }: RoleOptions, { download, unpack }: Steps): Promise<readonly ArchiveFile[]> {
  const fetched = await download({ repository, commit: base_commit, proxy }, signal);
  if (!fetched.ok) return stop("source", fetched.reason, { code: fetched.code });
  const archive = await unpack(fetched.bytes, base_commit);
  if (!archive.ok) return stop("source", archive.reason);
  // 비밀 검사가 기준에 있던 줄을 봐주므로 그 전에 맞춘다.
  if (treeOf(archive.files) !== base_tree) return stop("source", "tree_mismatch");
  return archive.files;
}

function treeOf(files: readonly ArchiveFile[]): string | null {
  try {
    return gitTreeSha(files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
  } catch (error) {
    if (error instanceof TreeError) return null;
    throw error;
  }
}
