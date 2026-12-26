// Claude Code가 스스로 보내는 확인 요청 둘(policy limits, remote settings)의 결과를 디버그 로그에서 읽어, 모델 토큰이 끊겼는지를 정한 글 한 줄로
// 파드 로그에 남긴다. 말을 거는 사람이 없어도 끊김을 알 수 있는 길이 이것이다. 새 요청은 보내지 않는다.
//
// - 줄의 꼴은 Claude Code의 약속이 아니다. 잰 판은 test/pins.test.ts에 있다. 모르는 꼴은 버리고, 아는 줄이 오래 없으면 모름이다. 모름은 끊김이 아니다.
// - 끊김: 401이 이어서 두 차례. 두 요청의 결과를 한 줄로 세워 세고, AUTH_WATCH.roundMs 안에 온 401은 한 차례로 친다. 어느 요청이든 성공하면 0으로
//   돌아간다: 한 요청만 늘 401이면 토큰은 살아 있다. 403·5xx·망 오류는 토큰이 어떤지 말해 주지 않아 세지도 돌리지도 않는다.
//   401 한 차례 뒤 두 요청의 마지막 결과가 모두 그런 것이면 의심이 아니라 모름이다: 의심에 머물면 확인하지 못하는 것이 드러나지 않는다. 센 수는 남는다.
//   함정: 두 요청의 차례는 시간마다 바뀔 수 있다. 다른 요청의 마지막 결과가 성공이면 그 요청의 이번 성공이 아직 적히지 않았을 수 있어, 둘째 401은
//   한 번 더 읽은 뒤에 센다.
// - 원문은 옮기지 않는다. 로그에 나가는 글자는 이 파일에 적힌 것과 차례 수뿐이다.
// - 읽기는 기다리지 않는다. 실패하거나 늦어도 다음 차례에 다시 보고, 본체의 시작과 끝은 이것을 기다리지 않는다.
import { constants, open } from "node:fs/promises";
import { quietLog } from "../session/quiet-log.ts";

// 본체 init이 모델 인증 확인의 기록을 읽는 간격과 상한.
// - silentMs: 확인 요청은 저마다 한 시간에 한 번이다. 두 번을 거른 뒤에야 모름으로 본다.
// - roundMs: 이만큼 떨어진 401만 다음 차례로 센다. 뜰 때는 한 요청이 같은 401을 두 번 적고 두 요청이 같은 순간에 나가므로, 그냥 세면 서버가
//   잠깐 잘못 답한 한 번이 두 번이 된다. 한 시간보다 짧아야 끊긴 뒤 두 시간 안에 두 번째를 센다.
// - maxBytes: 기록이 이보다 크면 읽은 뒤 비운다. 두 분류만 켠 기록은 500이 이어질 때도 다섯 시간에 10KB쯤이다.
// - readBytes: 한 번에 읽는 상한. 더 늘었으면 끝의 이만큼만 본다.
export const AUTH_WATCH = { everyMs: 60_000, silentMs: 3 * 3_600_000, roundMs: 30 * 60_000, maxBytes: 256 * 1024, readBytes: 64 * 1024 } as const;

export type AuthResult = "성공" | "401" | "403" | "5xx" | "망 오류" | "그 밖의 실패";
export type AuthCheck = "policy" | "settings";
export type AuthVerdict = "정상" | "의심" | "끊김" | "모름";

export interface AuthReading {
  readonly check: AuthCheck;
  readonly result: AuthResult;
  // 줄에 적힌 시각(ms).
  readonly at: number;
}

const LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[DEBUG\] (Policy limits|Remote settings): (.+)$/;

// 함정: 서버가 바뀐 것이 없다고 답하면(304) "Fetched successfully"가 나오지 않는다. 설정이 없는 계정의 404도 토큰은 받아들인 답이다.
const SHAPES = {
  "Policy limits": {
    check: "policy",
    success: ["Fetched successfully", "Using cached restrictions (304)"],
    failure: /^fetch failed \(([^()]*)\) from /,
    reasons: { "auth 401": "401", "auth 403": "403", http: "망 오류" },
    server: /^http 5\d\d$/,
  },
  "Remote settings": {
    check: "settings",
    success: ["Fetched successfully", "Using cached settings (304)", "No settings found (404)"],
    failure: /^Fetch attempt failed \(([^()]*)\)$/,
    reasons: { http_401: "401", http_403: "403", unknown_error: "망 오류" },
    server: /^http_5xx\/5\d\d$/,
  },
} as const satisfies Record<string, { check: AuthCheck; success: readonly string[]; failure: RegExp; reasons: Record<string, AuthResult>; server: RegExp }>;

// 결과를 적은 줄이 아니거나 모르는 꼴이면 null.
export function readAuthLine(line: string): AuthReading | null {
  const match = LINE.exec(line);
  if (match === null) return null;
  const at = Date.parse(match[1]!);
  if (Number.isNaN(at)) return null;
  const shape = SHAPES[match[2] as keyof typeof SHAPES];
  const text = match[3]!;
  if ((shape.success as readonly string[]).includes(text)) return { check: shape.check, result: "성공", at };
  const reason = shape.failure.exec(text)?.[1];
  if (reason === undefined) return null;
  const known = new Map<string, AuthResult>(Object.entries(shape.reasons)).get(reason);
  return { check: shape.check, result: known ?? (shape.server.test(reason) ? "5xx" : "그 밖의 실패"), at };
}

type Timing = { readonly [K in keyof typeof AUTH_WATCH]: number };

export class AuthRecord {
  private readonly last: Record<AuthCheck, { result: AuthResult | null; silentMs: number }> = { policy: { result: null, silentMs: 0 }, settings: { result: null, silentMs: 0 } };
  private refused = 0;
  private refusedAt = 0;
  // 아직 세지 않은 둘째 401.
  held: AuthReading | null = null;

  constructor(private readonly timing: Pick<Timing, "silentMs" | "roundMs">) {}

  take(reading: AuthReading): void {
    this.last[reading.check] = { result: reading.result, silentMs: 0 };
    if (reading.result === "성공") {
      this.refused = 0;
      this.held = null;
    }
    if (reading.result !== "401") return;
    if (this.refused > 0 && reading.at - this.refusedAt < this.timing.roundMs) return;
    const other = this.last[reading.check === "policy" ? "settings" : "policy"];
    if (this.refused === 1 && other.result === "성공") {
      this.held ??= reading;
      return;
    }
    this.count(reading);
  }

  // held를 본 뒤 한 번 더 읽었다. 그사이 성공이 없었으면 세고 true다.
  settle(held: AuthReading | null): boolean {
    if (held === null || this.held !== held) return false;
    this.count(held);
    return true;
  }

  private count(reading: AuthReading): void {
    this.held = null;
    this.refused += 1;
    this.refusedAt = reading.at;
  }

  // 시간이 흘렀다. 두 요청 모두 아는 줄이 silentMs 동안 없었으면 그때마다 한 번 true다.
  pass(ms: number): boolean {
    const checks = Object.values(this.last);
    for (const check of checks) {
      check.silentMs += ms;
      if (check.silentMs >= this.timing.silentMs) check.result = null;
    }
    if (checks.some((check) => check.silentMs < this.timing.silentMs)) return false;
    for (const check of checks) check.silentMs = 0;
    this.refused = 0;
    this.held = null;
    return true;
  }

  get verdict(): AuthVerdict {
    if (this.refused >= 2) return "끊김";
    const results = Object.values(this.last).map((check) => check.result);
    if (this.refused === 1) return results.some((result) => result === "성공" || result === "401") ? "의심" : "모름";
    return results.includes("성공") ? "정상" : "모름";
  }

  // 함정: 관측 쪽(homelab의 vector)이 이 줄 전체를 정규식으로 맞춘다. 글자를 바꾸면 경보가 조용히 끊긴다.
  line(): string {
    return `모델 인증 확인: ${this.verdict}(이어진 401 ${this.refused}차례, 정책 ${this.last.policy.result ?? "모름"}, 설정 ${this.last.settings.result ?? "모름"})`;
  }
}

export type GrownRead = { readonly kind: "read"; readonly lines: readonly string[]; readonly offset: number } | { readonly kind: "absent" } | { readonly kind: "failed" };

// offset 뒤에 늘어난, 줄바꿈으로 끝난 줄들. 끝나지 않은 줄은 다음 차례에 다시 읽는다.
// 상한을 넘은 파일은 읽은 뒤 비운다. Claude Code는 쓸 때마다 파일을 새로 열어 끝에 붙이므로(2.1.348·2.1.358 실측) 비운 자리부터 다시 쌓인다.
// 읽기와 비우기 사이에 붙은 줄은 잃는다. 다음 확인이 같은 것을 다시 적는다.
export async function readGrown(path: string, offset: number, limits: Pick<Timing, "maxBytes" | "readBytes">): Promise<GrownRead> {
  try {
    // 링크는 따라가지 않는다. 읽기만으로 열면 파이프에서 쓰는 쪽을 기다리며 멈추므로 쓰기로도 연다.
    const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) return { kind: "failed" };
      const from = Math.max(info.size < offset ? 0 : offset, info.size - limits.readBytes);
      const bytes = new Uint8Array(info.size - from);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, from);
      const end = bytes.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
      const lines = new TextDecoder().decode(bytes.subarray(0, end)).split("\n").slice(0, -1);
      if (info.size <= limits.maxBytes) return { kind: "read", lines, offset: from + end };
      await file.truncate(0);
      return { kind: "read", lines, offset: 0 };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { kind: (error as { code?: unknown }).code === "ENOENT" ? "absent" : "failed" };
  }
}

export interface AuthWatchOptions {
  readonly path: string;
  readonly timing: Timing;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly log: (line: string) => void;
  readonly read?: typeof readGrown;
}

export function watchAuth(options: AuthWatchOptions): { cancel(): void } {
  const { path, timing, setTimer, read = readGrown } = options;
  // 한 줄이 던져도 그 뒤의 마지막 판정을 낸다. 여기서 던지면 받는 곳이 없어 본체 init이 끝난다.
  const log = quietLog(options.log);
  const record = new AuthRecord(timing);
  let offset = 0;
  let reading = false;
  let blind = false;
  let cancelled = false;
  const look = async () => {
    const { held } = record;
    const got = await read(path, offset, timing);
    if (cancelled) return;
    if (got.kind === "failed" && !blind) log("모델 인증 확인의 기록을 읽지 못했다. 다시 본다");
    blind = got.kind === "failed";
    if (got.kind === "read") offset = got.offset;
    const readings = got.kind === "read" ? got.lines.map(readAuthLine).filter((found) => found !== null) : [];
    let healthy: string | null = null;
    for (const found of readings) {
      record.take(found);
      if (found.result === "성공") healthy = record.line();
    }
    // 읽지 못한 차례에도 센다: 미루기만 하면 기록이 사라진 채 끊긴 토큰을 알리지 못한다.
    const settled = record.settle(held);
    // 관측 쪽은 정상 줄로만 끊김을 푼다. 성공 뒤의 결과로 끝난 차례의 마지막 줄만 내면 새 토큰의 성공이 묻혀 옛 끊김이 남는다.
    // 함정: 줄의 "성공"은 앞 차례의 것일 수 있어 근거가 되지 않는다. 이번에 읽은 성공만 따로 낸다.
    // 함정: 보류한 401이 있으면 판정은 아직 의심이어도 그 성공 뒤에 401을 이미 두 차례 읽었다. 풀지 않고 다음 읽기에 맡긴다.
    if (healthy !== null && record.held === null && (record.verdict === "의심" || record.verdict === "모름")) log(healthy);
    if (readings.length > 0 || settled) log(record.line());
  };
  const tick = () => {
    cancelTimer = setTimer(timing.everyMs, tick);
    if (record.pass(timing.everyMs)) log(record.line());
    // 앞 읽기가 돌아오지 않았으면 겹쳐 읽지 않는다. 모름은 그동안에도 센다.
    if (reading) {
      if (record.settle(record.held)) log(record.line());
      return;
    }
    reading = true;
    void look().finally(() => (reading = false));
  };
  let cancelTimer = setTimer(timing.everyMs, tick);
  return {
    cancel: () => {
      cancelled = true;
      cancelTimer();
    },
  };
}
