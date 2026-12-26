// 공개 저장소의 커밋 하나를 codeload.github.com에서 압축본으로 받는다. 네트워크는 src/github/get.ts 한 자리로만 나간다.
// 받은 바이트가 맞는지는 archive.ts와 workspace.ts가 본다.
import { type GetLimits, type GetRejection, getPublic, REPOSITORY } from "../github/get.ts";
import { GIT_SHA } from "./git-object.ts";

export type FetchLimits = GetLimits;
export const FETCH_LIMITS: FetchLimits = { deadlineMs: 120_000, bytes: 32 * 1024 * 1024 };

export interface SourceRequest {
  // "소유 계정/저장소".
  readonly repository: string;
  readonly commit: string;
  // http://<호스트>:<포트>
  readonly proxy: string;
}

// 앞의 둘은 아무것도 보내지 않았다.
export type FetchRejection = "repository_invalid" | "commit_invalid" | GetRejection;

// code는 HTTP 상태나 오류 코드다.
export type Fetched = { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly reason: FetchRejection; readonly code: string | null };
const rejected = (reason: FetchRejection, code: string | null = null) => ({ ok: false, reason, code }) as const;

// ca는 시스템이 믿는 발급 기관 대신 쓸 PEM이다.
export async function fetchArchive({ repository, commit, proxy }: SourceRequest, signal: AbortSignal, { limits = FETCH_LIMITS, ca }: { readonly limits?: FetchLimits; readonly ca?: string } = {}): Promise<Fetched> {
  if (!REPOSITORY.test(repository)) return rejected("repository_invalid");
  if (!GIT_SHA.test(commit)) return rejected("commit_invalid");
  const got = await getPublic(`https://codeload.github.com/${repository}/tar.gz/${commit}`, { proxy, limits, ca }, signal);
  return got.ok ? { ok: true, bytes: got.bytes } : rejected(got.reason, got.code);
}
