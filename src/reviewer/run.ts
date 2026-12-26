// 부탁 하나로 변경 묶음 하나를 리뷰하고 결과 하나를 돌려준다. 앞 단계가 실패하면 뒤 단계는 부르지 않는다.
// 비밀이 보이면 리뷰어를 띄우지 않는다. 까닭의 표와 부르는 쪽이 갖출 것은 role.md에 있다.
import { statfsSync } from "node:fs";
import { mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type ArchiveFile, readArchive } from "../author/archive.ts";
import { type Bundle, readBundle } from "../author/bundle.ts";
import { fetchArchive } from "../author/fetch.ts";
import { GIT_SHA, gitBlobSha, gitTreeSha, TreeError } from "../author/git-object.ts";
import { targetOf } from "../author/request.ts";
import { leftoverProcesses } from "../author/verify.ts";
import type { Result } from "../contract/v1/index.ts";
import { QUESTION_MAX_BYTES } from "../diagnosis/settings.ts";
import { readBundleFile } from "../executor/bundle-file.ts";
import { rootWorkspace, TERMINATION_LOG } from "../executor/workspace.ts";
import { decodeJson, fieldsOf, matching, oneOf, pickOf, settle, type ShapeReason, stringOf } from "../reader/strict.ts";
import { REVIEW_LIMITS, type ReviewEnd, runReview } from "./codex.ts";
import { credentialFrom } from "./codex-config.ts";
import { REQUEST_MAX_CHARS } from "./instructions.ts";
import { type Material, makeMaterial } from "./material.ts";
import { secretGoingOut } from "./outgoing.ts";
import { type Ending, resultOf, type Stage } from "./result.ts";
import { settleReview } from "./review.ts";

// 대리가 이 프로그램을 띄우기 전에 묶음을 써 두는 자리. 대리가 실행마다 비우는 작업 공간의 바로 아래다.
export const REVIEW_BUNDLE_FILE = "/tmp/olive-review.bundle";

export const REQUEST_FORMAT = "olive-review-request/v1";
// self_review: 작성 역할이 만든, 아직 게시하지 않은 묶음을 본다.
export const REQUEST_KINDS = ["self_review"] as const;
const REQUEST_FIELDS = ["format", "kind", "repository", "base_commit", "base_tree", "bundle_digest", "request"] as const;

export interface RoleOptions {
  // 표준 입력으로 받은 바이트.
  readonly input: Uint8Array;
  readonly bundleFile: string;
  readonly codexBin: string;
  // 이 실행이 새로 만들 폴더. 자격 파일이 잠깐 놓이므로 부모가 메모리 파일 시스템이어야 한다. 끝날 때 지운다.
  readonly stateDir: string;
  readonly auth: { readonly method: string; readonly token: string };
  readonly relayUrl: string;
  readonly proxy: string;
  readonly signal: AbortSignal;
}

// 단계마다의 실제 부품. 시험이 실패를 넣고 부른 횟수를 세는 자리다.
export interface Steps {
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

export async function runRole(options: RoleOptions, steps: Steps = STEPS): Promise<Result> {
  const ending = await run(options, steps).catch((error: unknown) => {
    if (error instanceof Stopped) return error.ending;
    throw error;
  });
  return resultOf(ending);
}

async function run(options: RoleOptions, steps: Steps): Promise<Ending> {
  const request = requestOf(options);
  await makeState(options.stateDir, steps);
  let ending: Ending;
  try {
    ending = await reviewed(request, options, steps);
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

interface Request {
  readonly repository: string;
  // GitHub의 숫자 ID.
  readonly target: number;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly bundle_digest: string;
  readonly request: string;
}

function requestOf({ input, auth }: RoleOptions): Request {
  const read = settle((refuse: (reason: ShapeReason | "kind_unknown") => never) => {
    const value = decodeJson(input, QUESTION_MAX_BYTES);
    // 다른 종류의 부탁은 칸도 다르다. 칸을 세기 전에 가른다.
    const { format, kind } = pickOf(value, ["format", "kind"]);
    oneOf(format, [REQUEST_FORMAT]);
    if (typeof kind === "string" && !(REQUEST_KINDS as readonly string[]).includes(kind)) return refuse("kind_unknown");
    const fields = fieldsOf(value, REQUEST_FIELDS);
    oneOf(fields.kind, REQUEST_KINDS);
    return {
      // "소유 계정/저장소".
      repository: matching(fields.repository, /^[\x21-\x7e]{1,140}$/),
      base_commit: matching(fields.base_commit, GIT_SHA),
      base_tree: matching(fields.base_tree, GIT_SHA),
      bundle_digest: matching(fields.bundle_digest, /^[0-9a-f]{64}$/),
      request: stringOf(fields.request),
    };
  });
  if (!read.ok) return stop("request", read.reason === "kind_unknown" ? "kind_unknown" : "request_invalid");
  // makeMaterial도 거절하지만 그때는 원본을 이미 받은 뒤다.
  if (!read.request.isWellFormed() || read.request.trim() === "" || read.request.length > REQUEST_MAX_CHARS) return stop("request", "request_invalid");
  // 작성 역할이 고칠 수 있는 저장소만 리뷰한다.
  const target = targetOf(read.repository);
  if (target === null) return stop("request", "repository_refused");
  const credential = credentialFrom(auth, Date.now() + REVIEW_LIMITS.totalMs);
  if (typeof credential === "string") return stop("request", credential);
  return { ...read, target: target.id };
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

async function reviewed(request: Request, options: RoleOptions, steps: Steps): Promise<Ending> {
  const material = await materialOf(request, options, steps);
  const { codexBin, stateDir, auth, relayUrl, signal } = options;
  const { end, attempt, reviewer } = await steps.review({ codexBin, material: material.bytes, stateDir, auth, relayUrl, limits: REVIEW_LIMITS, signal });
  // attempt의 이름은 넷뿐이라 한도와 다른 실패를 가르지 못한다. 까닭은 end에서 읽는다.
  if (end.kind !== "finished") return stop("reviewer", reasonOf(end), { reviewer });
  const settled = settleReview(attempt, material, reviewer, Date.now());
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

function reasonOf(end: Exclude<ReviewEnd, { readonly kind: "finished" }>): string {
  switch (end.kind) {
    case "not_started":
    case "failed":
      return end.reason;
    case "limited":
      return end.cause;
    case "login_failed":
    case "timed_out":
    case "cancelled":
      return end.kind;
  }
}

// 원본과 묶음의 바이트를 이 함수 안에만 둔다: 리뷰어가 도는 동안 메모리에 남지 않는다.
async function materialOf(request: Request, options: RoleOptions, steps: Steps): Promise<Material> {
  const { bytes, bundle } = bundleOf(request, options.bundleFile, steps);
  const files = await source(request, options, steps);
  const secret = secretGoingOut(request.request, bundle, files);
  if (secret !== null) return stop("secrets", secret.reason, { file: secret.file, code: secret.code });
  const { target: repository, base_commit, base_tree, bundle_digest } = request;
  const made = makeMaterial({ repository, base_commit, base_tree, bundle_digest, request: request.request, files, bundle: bytes }, []);
  return made.ok ? made.material : stop("material", made.reason);
}

function bundleOf({ target, base_commit, base_tree, bundle_digest }: Request, path: string, { open }: Steps): { readonly bytes: Uint8Array; readonly bundle: Bundle } {
  const bytes = open(path);
  if (typeof bytes === "string") return stop("bundle", bytes === "none" ? "bundle_missing" : `bundle_${bytes}`);
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== bundle_digest) return stop("bundle", "bundle_digest_mismatch");
  const bundle = readBundle(bytes, [], target);
  if (!bundle.ok) return stop("bundle", bundle.reason, { file: bundle.file, rule: bundle.rule });
  if (bundle.head.base_commit !== base_commit) return stop("bundle", "base_commit_mismatch");
  if (bundle.head.base_tree !== base_tree) return stop("bundle", "base_tree_mismatch");
  return { bytes, bundle };
}

async function source({ repository, base_commit, base_tree }: Request, { proxy, signal }: RoleOptions, { download, unpack }: Steps): Promise<readonly ArchiveFile[]> {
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
