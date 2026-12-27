// 공개 PR 리뷰가 판정 없이 끝났을 때 낼 수 있는 단계와 까닭의 이름 전부. 결과를 읽는 감독이 이 표로 역할이 낼 수 없는 이름을 가린다.
// 이름은 단계마다의 타입에만 있다. Record라 역할이 이름을 더하거나 빼면 타입 검사가 여기서 실패한다. 뜻은 role.md와 pull.md의 표에 있다.
import type { ArchiveRejection } from "../author/archive.ts";
import type { FetchRejection } from "../author/fetch.ts";
import type { NotStarted } from "./codex.ts";
import type { CredentialProblem, PlanProblem } from "./codex-config.ts";
import type { LimitCause, RunFailure } from "./codex-events.ts";
import type { OutgoingSecret } from "./outgoing.ts";
import type { PullMaterialRejection } from "./pull-material.ts";
import type { Stage } from "./result.ts";
import type { ResultReason } from "./review.ts";

// 요금제의 이름을 붙인 까닭은 앞의 이름 하나로 센다.
type Named<R extends string> = Exclude<R, PlanProblem> | (Extract<R, PlanProblem> extends never ? never : "plan_unsupported");
type Names<R extends string> = Readonly<Record<Named<R>, true>>;

const CREDENTIAL: Names<CredentialProblem> = { auth_not_subscription: true, credential_unusable: true, credential_expired: true, plan_unsupported: true };
export const PULL_FAILURES: {
  readonly request: Names<CredentialProblem | "request_invalid">;
  readonly state: Names<"state_dir_invalid" | "state_not_memory" | "state_dir_exists" | "state_dir_failed">;
  readonly source: Names<FetchRejection | ArchiveRejection | "tree_mismatch">;
  readonly material: Names<PullMaterialRejection>;
  readonly secrets: Names<OutgoingSecret["reason"]>;
  readonly reviewer: Names<NotStarted | RunFailure | LimitCause | "login_failed" | "timed_out" | "cancelled">;
  readonly review: Names<ResultReason>;
  readonly processes: Names<"reviewer_unknown" | "reviewer_running">;
  readonly output: Names<"state_not_cleared" | "cancelled">;
} = {
  request: { ...CREDENTIAL, request_invalid: true },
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
    ...CREDENTIAL, relay_invalid: true, path_invalid: true, material_invalid: true, image_unfit: true, state_dir_failed: true, credential_exposed: true, version_mismatch: true, launch_failed: true,
    invalid_stream: true, tool_attempted: true, model_rerouted: true, no_answer: true, answer_too_long: true, answer_incomplete: true, credential_in_answer: true, context_exceeded: true, access_denied: true, overloaded: true, server_error: true,
    disconnected: true, turn_failed: true, exit_nonzero: true, output_limit: true, cleanup_failed: true,
    usage_limit: true, rate_limit: true, not_in_plan: true, login_failed: true, timed_out: true, cancelled: true,
  },
  review: {
    too_large: true, not_json: true, duplicate_key: true, unknown_field: true, shape: true, other_bundle: true, finding_count: true, unknown_path: true, line_range: true, text_empty: true, text_too_long: true, text_hidden_character: true,
    pass_with_serious: true, pass_incomplete: true, changes_without_finding: true,
  },
  processes: { reviewer_unknown: true, reviewer_running: true },
  output: { state_not_cleared: true, cancelled: true },
};
export type PullStage = keyof typeof PULL_FAILURES & Stage;
