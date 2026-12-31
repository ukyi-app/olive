// 두 리뷰가 판정 없이 끝났을 때 낼 수 있는 단계와 까닭의 이름 전부. 결과를 읽는 감독이 이 표로 역할이 낼 수 없는 이름을 가린다.
// 이름은 단계마다의 타입에만 있다. Record라 역할이 이름을 더하거나 빼면 타입 검사가 여기서 실패한다. 뜻은 role.md와 pull.md의 표에 있다.
// 역할이 글자로 적어 타입이 잇지 못하는 이름(run.ts의 stop)은 test/reviewer/run.test.ts가 자체 리뷰의 표와 견준다.
import type { ArchiveRejection } from "../author/archive.ts";
import type { BundleRejection } from "../author/bundle.ts";
import type { FetchRejection } from "../author/fetch.ts";
import type { AuthProblem } from "../claude/ask.ts";
import type { readBundleFile } from "../executor/bundle-file.ts";
import type { ReviewStop } from "./claude.ts";
import type { MaterialRejection } from "./material.ts";
import type { OutgoingSecret } from "./outgoing.ts";
import type { PullMaterialRejection } from "./pull-material.ts";
import type { Stage } from "./result.ts";
import type { ResultReason, SelfReason } from "./review.ts";

type Names<R extends string> = Readonly<Record<R, true>>;

const AUTH: Names<AuthProblem> = { auth_not_subscription: true, credential_unusable: true };
export const PULL_FAILURES: {
  readonly request: Names<AuthProblem | "request_invalid" | "same_model">;
  readonly state: Names<"state_dir_invalid" | "state_not_memory" | "state_dir_exists" | "state_dir_failed">;
  readonly source: Names<FetchRejection | ArchiveRejection | "tree_mismatch">;
  readonly material: Names<PullMaterialRejection>;
  readonly secrets: Names<OutgoingSecret["reason"]>;
  readonly reviewer: Names<ReviewStop>;
  readonly review: Names<ResultReason>;
  readonly processes: Names<"reviewer_unknown" | "reviewer_running">;
  readonly output: Names<"state_not_cleared" | "cancelled">;
} = {
  request: { ...AUTH, request_invalid: true, same_model: true },
  state: { state_dir_invalid: true, state_not_memory: true, state_dir_exists: true, state_dir_failed: true },
  source: {
    repository_invalid: true, commit_invalid: true, proxy_invalid: true, proxy_refused: true, redirected: true, not_found: true, http_rejected: true, encoded: true, too_large: true, unavailable: true, network: true, timed_out: true, cancelled: true,
    archive_unreadable: true, tar_too_large: true, ratio_too_high: true, too_many_names: true, file_too_large: true, header_invalid: true, tar_truncated: true, trailing_bytes: true, global_header_invalid: true, commit_mismatch: true, pax_unsupported: true,
    link: true, special_file: true, entry_unsupported: true, mode_unsupported: true, top_folder_invalid: true, duplicate_name: true, parent_missing: true, empty_folder: true,
    path_not_utf8: true, path_invalid: true, path_noncanonical: true, path_git_alias: true, path_windows: true, file_directory_conflict: true, path_collision: true, tree_mismatch: true,
  },
  material: { nothing_changed: true, material_too_large: true },
  secrets: { secret_in_request: true, secret_in_title: true, secret_in_body: true, secret_in_path: true, secret_in_file: true },
  reviewer: {
    ...AUTH, credential_exposed: true, relay_invalid: true, material_too_large: true, state_dir_failed: true, launch_failed: true,
    mismatch_tools: true, mismatch_mcp: true, mismatch_skills: true, mismatch_plugins: true, mismatch_hooks: true, mismatch_permission_mode: true, mismatch_model: true, mismatch_credential_source: true, mismatch_version: true, mismatch_session: true,
    tool_use: true, asked_again: true, refused: true, request_forbidden: true, login_failed: true, rate_limit: true, billing: true, usage_credits: true, input_tokens: true, output_tokens: true, usage_unknown: true,
    unfinished: true, invalid_stream: true, no_init: true, no_result: true, api_error: true, execution_error: true, exit_nonzero: true, stream_limit: true, timed_out: true, cancelled: true,
    credential_in_answer: true,
  },
  review: {
    too_large: true, not_json: true, duplicate_key: true, unknown_field: true, shape: true, other_bundle: true, finding_count: true, unknown_path: true, line_range: true, text_empty: true, text_too_long: true, text_hidden_character: true,
    pass_with_serious: true, pass_incomplete: true, changes_without_finding: true,
  },
  processes: { reviewer_unknown: true, reviewer_running: true },
  output: { state_not_cleared: true, cancelled: true },
};
export type PullStage = keyof typeof PULL_FAILURES & Stage;

type BundleFileProblem = Exclude<ReturnType<typeof readBundleFile>, Uint8Array | "none">;
// 묶음은 bundle 단계에서 읽고 자료를 만들 때 다시 읽는다.
const BUNDLE: Names<BundleRejection | "bundle_digest_mismatch" | "base_commit_mismatch"> = {
  bundle_digest_mismatch: true, base_commit_mismatch: true, base_tree_mismatch: true, base_special_mode: true, base_entry_mismatch: true, result_tree_mismatch: true,
  protected_rule_invalid: true, bundle_too_large: true, bundle_truncated: true, trailing_bytes: true,
  head_unreadable: true, head_not_canonical: true, format_unknown: true, head_shape: true, repository_mismatch: true, title_invalid: true, body_invalid: true,
  no_changes: true, too_many_changes: true, entry_shape: true, entry_mode: true, entry_order: true, entry_duplicate: true,
  path_invalid: true, path_noncanonical: true, path_git_alias: true, path_windows: true, file_directory_conflict: true, path_collision: true, protected_path: true,
  content_mismatch: true, content_binary: true,
};
// 자체 리뷰의 표. 같은 코드가 내는 단계는 위의 표를 그대로 쓴다.
export const SELF_FAILURES = {
  ...PULL_FAILURES,
  request: { ...PULL_FAILURES.request, kind_unknown: true, repository_refused: true },
  bundle: {
    ...BUNDLE, bundle_missing: true,
    bundle_not_finished: true, bundle_leftover: true, bundle_stopped: true, bundle_bad_folder: true, bundle_link: true, bundle_unreadable: true, bundle_not_file: true, bundle_not_own: true, bundle_hard_link: true, bundle_empty: true, bundle_too_large: true, bundle_changed: true,
  } satisfies Names<keyof typeof BUNDLE | "bundle_missing" | `bundle_${BundleFileProblem}`>,
  material: { ...BUNDLE, request_invalid: true, material_too_large: true } satisfies Names<MaterialRejection>,
  review: { ...PULL_FAILURES.review, checked_twice: true, pass_unchecked: true } satisfies Names<SelfReason>,
} satisfies Readonly<Record<Stage, Names<string>>>;
