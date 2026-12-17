// 본체 init의 설정. 환경을 읽지 않는다: 차트가 고정 인자 넷을 넘긴다(src/main/body-init.ts).
// 본체 컨테이너는 Claude에 넘길 환경만 새로 만들고, 자기 환경에서 아무 이름도 읽지 않는다.
import { isAbsolute } from "node:path";

export interface BodySettings {
  // 제어 컨테이너가 만든 중계 폴더(본체에는 읽기 전용으로 붙는다).
  readonly relayDir: string;
  // 본체 전용 실행 폴더의 뿌리(실행마다 <이름>/{home,work,tmp}를 만든다).
  readonly bodyDir: string;
  // Claude Code 실행 파일.
  readonly claudeBin: string;
  // 자격·중계 소켓을 연 쪽이어야 하는 제어 컨테이너의 uid(SO_PEERCRED).
  readonly controlUid: number;
}

export type BodyArgvResult = { readonly ok: true; readonly settings: BodySettings } | { readonly ok: false; readonly problem: "count" | "relay_dir" | "body_dir" | "claude_bin" | "control_uid" };

// Claude의 고정 argv(P/supervisor.md §5: 기본 도구를 끈다). 중계·지시에서 받지 않는다.
export const CLAUDE_ARGV = ["--tools", ""] as const;

// Claude의 화면 크기(고정, 설계 2.1의 중계 터미널 200×50).
export const PTY_SIZE = { cols: 200, rows: 50 } as const;

// Claude에 주는 PATH와 자격 환경 이름. 다른 인증 변수(API 키 등)는 OAuth보다 앞설 수 있어 넣지 않는다.
export const CLAUDE_PATH = "/usr/local/bin:/usr/bin:/bin";
export const CREDENTIAL_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

// 기다림의 고정 값.
// - pollMs: 자격·중계 소켓이 생겼는지 다시 보는 간격.
// - relayWaitMs: 자격을 받은 뒤 중계 소켓을 기다리는 상한. 제어는 중계를 자격보다 먼저 연다(설계 2.3의 5·6).
// - stopGraceMs: SIGTERM 뒤 Claude에 SIGKILL을 보내기까지. 본체 init 전체가 5초 안에 끝나야 해서(J3) 남은 1초를 회수·끝내기에 둔다.
// - flushMs: Claude가 끝난 뒤 중계에 아직 쓰지 못한 화면을 마저 쓰는 상한. stopGraceMs와 더해도 J3의 5초 안이다.
// 자격 소켓은 상한 없이 기다린다: session_start가 언제 올지는 감독이 정하고, 제어 쪽은 자격 넘기기부터 첫 idle까지를 120초
// (src/session/config.ts의 bodyStartWaitMs)로 끊는다.
export const BODY_TIMING = { pollMs: 200, relayWaitMs: 30_000, stopGraceMs: 4_000, flushMs: 500 } as const;

const UID = /^(0|[1-9][0-9]{0,9})$/;

// <중계 폴더> <본체 폴더> <Claude 실행 파일> <제어 uid>. 경로는 절대 경로, uid는 10진수 0 ~ 2^32-2.
export function bodySettingsFromArgv(argv: readonly string[]): BodyArgvResult {
  if (argv.length !== 4) return { ok: false, problem: "count" };
  const [relayDir, bodyDir, claudeBin, uid] = argv as [string, string, string, string];
  if (!isAbsolute(relayDir)) return { ok: false, problem: "relay_dir" };
  if (!isAbsolute(bodyDir)) return { ok: false, problem: "body_dir" };
  if (!isAbsolute(claudeBin)) return { ok: false, problem: "claude_bin" };
  if (!UID.test(uid) || Number(uid) > 0xfffffffe) return { ok: false, problem: "control_uid" };
  return { ok: true, settings: { relayDir, bodyDir, claudeBin, controlUid: Number(uid) } };
}
