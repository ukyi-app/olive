// 자체 리뷰 프로그램 대신 도는 고정 프로그램(종단 시험용). stdin의 부탁과 작업 폴더의 묶음을 읽어 그 묶음의 영수증을 낸다. 묶음 파일은 시험의 띄우기가 대리 대신 써 둔다.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBundle } from "../../src/author/bundle.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { canonicalJson } from "../../src/contract/v1/index.ts";
import { CODEX_VERSION, REVIEW_MODEL } from "../../src/reviewer/codex-config.ts";
import { RECEIPT_FORMAT, RULES_REVISION } from "../../src/reviewer/instructions.ts";
import { readReviewRequest } from "../../src/reviewer/request.ts";
import { resultOf } from "../../src/reviewer/result.ts";
import { sha256Hex } from "../../src/transport/artifact.ts";

const input = readFileSync(0);
writeFileSync(join(process.cwd(), "received-request.bin"), input);
writeFileSync(join(process.cwd(), "received-credential.txt"), process.env.OLIVE_REVIEWER_TOKEN ?? "");
const request = readReviewRequest(input);
if (!request.ok) process.exit(3);
const bundle = readFileSync(join(process.cwd(), "input.bin"));
const read = readBundle(bundle, [], HOMELAB_SMOKE);
if (!read.ok || sha256Hex(bundle) !== request.bundle_digest) process.exit(4);
const { repository, base_commit, result_tree } = read.head;
const receipt = {
  format: RECEIPT_FORMAT, bundle_digest: request.bundle_digest, repository, base_commit, result_tree, material_digest: "a".repeat(64), rules_revision: RULES_REVISION,
  tool: "codex", tool_version: CODEX_VERSION, model: REVIEW_MODEL, verdict: "changes_requested", findings: 1, serious: 1, omitted: 0, reviewed_at: 1_800_000_000_000,
} as const;
const finding = { path: "README.md", side: "new", from_line: 1, to_line: 1, severity: "P1", title: "인사말이 틀렸다", detail: "DETAIL-TEXT", fix: "FIX-TEXT" } as const;
process.stdout.write(JSON.stringify(resultOf(
  request.request.startsWith("한도")
    ? { outcome: "failed", stage: "reviewer", reason: "usage_limit" }
    : { outcome: "completed", stage: "output", reason: "changes_requested", reviewed: { receipt, bytes: new Uint8Array(Buffer.from(canonicalJson(receipt))), findings: [finding], paths: ["README.md"] } },
)));
