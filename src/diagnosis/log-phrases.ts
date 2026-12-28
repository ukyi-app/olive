// 진단이 줄 수를 세는 오류 구절의 표와, 표에서만 짓는 질의. 로그의 글을 넘기지 않는 클러스터에서도 까닭을 가르려고 둔다.
// 모델이 고르는 것은 앱의 이름과 시간 창뿐이다. 이 파일의 어떤 함수도 모델의 글을 질의에 넣지 않는다.
//
// 구절은 줄의 첫 글자부터 맞춘다. 같은 낱말이 경보나 답의 글에 실려도 세지 않는다:
// - 봇은 한 줄에 JSON 하나를 time, event, 나머지 칸의 차례로 찍고, 수집기는 그 줄을 풀지 않고 _msg에 통째로 둔다.
//   값 속의 따옴표는 \"가 되므로 ,"칸":은 진짜 칸에만 맞는다.
// - 감독의 줄은 logLine(src/main/supervisor.ts)이 짓는다. 둘이 갈라지면 test/diagnosis/log-phrases.test.ts가 실패한다.
// - 봇의 줄은 봇 저장소의 test/log-phrases.test.ts가 실제로 찍어 견준다. 그 시험에는 이 표의 사본이 있다.
// 함정: 봇의 구절을 여기서만 바꾸면 어느 시험도 실패하지 않고, 봇의 줄과 어긋난 구절은 늘 0건이 된다.

interface Phrase {
  // 줄의 앞머리에 맞는 정규식(RE2). 질의가 역따옴표로 싸므로 역따옴표를 쓰지 않는다.
  readonly pattern: string;
  readonly means: string;
  // 관리자가 돌릴 읽기 명령이나 볼 자리.
  readonly next: string;
}

interface Source {
  readonly about: string;
  readonly namespace: string;
  readonly container: string;
  readonly phrases: Readonly<Record<string, Phrase>>;
}

const event = (name: string) => `^[{]"time":"[^"]*","event":"${name}"[,}]`;
const eventWith = (name: string, field: string) => `^[{]"time":"[^"]*","event":"${name}",(.*,)?${field}[,}]`;
const BOT = "kubectl -n app-homelab-bot logs deploy/homelab-bot";
const MIGRATE = "kubectl -n app-homelab-bot logs job/homelab-bot-migrate";
const SUPERVISOR = "kubectl -n olive-control logs deploy/supervisor -c supervisor";

export const LOG_SOURCES = {
  "homelab-bot": {
    about: "봇의 시작 실패, Discord 끊김",
    namespace: "app-homelab-bot",
    container: "app",
    phrases: {
      config_invalid: { pattern: event("config_invalid"), means: "설정 값이 없거나 틀려 봇이 뜨지 못함", next: `${BOT} --previous 에서 이 줄의 problems(틀린 설정의 이름)` },
      schema_not_migrated: { pattern: event("schema_not_migrated"), means: "데이터베이스 이관이 덜 되어 봇이 뜨지 못함", next: MIGRATE },
      database_unavailable: { pattern: event("database_unavailable"), means: "데이터베이스를 읽지 못해 봇이 뜨지 못함", next: `${BOT} --previous 에서 이 줄의 code나 reason(있으면), 데이터베이스 파드의 상태` },
      publisher_start_failed: { pattern: event("publisher_start_failed"), means: "설정과 데이터베이스는 지났지만 봇의 본 일을 띄우지 못함", next: `${BOT} --previous 에서 이 줄의 problems나 reason, code(있으면)` },
      gateway_open_failed: { pattern: event("gateway_open_failed"), means: "Discord 연결을 열지 못함(다시 시도한다)", next: `${BOT} 에서 이 줄의 reason이나 code(있으면)` },
      gateway_closed: { pattern: event("gateway_closed"), means: "Discord 연결이 닫힘. 고장이 없어도 이따금 닫혔다 곧 다시 붙고, 봇을 정상으로 끝낼 때도 찍힐 수 있다", next: `${BOT} 에서 이 줄의 code, 뒤따른 gateway_ready나 gateway_resumed` },
      gateway_halted: { pattern: event("gateway_halted"), means: "다시 붙어도 소용없는 코드로 닫혀 봇이 Discord 연결을 포기함", next: `${BOT} 에서 이 줄의 code` },
      gateway_halted_token: { pattern: eventWith("gateway_halted", '"code":4004'), means: "gateway_halted 가운데 Discord가 봇의 토큰을 거절함(4004)", next: "Discord 개발자 포털의 봇 토큰과 봇에 넣은 값이 같은지" },
      gateway_halted_intents: { pattern: eventWith("gateway_halted", '"code":401[34]'), means: "gateway_halted 가운데 틀렸거나 허락받지 않은 intent를 요구함(4013, 4014)", next: "Discord 개발자 포털의 Privileged Gateway Intents" },
    },
  },
  "homelab-bot-migrate": {
    about: "봇의 이관 실패",
    namespace: "app-homelab-bot",
    container: "migrate",
    phrases: {
      config_invalid: { pattern: event("config_invalid"), means: "데이터베이스 주소가 없어 이관을 시작하지 못함", next: MIGRATE },
      migrations_failed: { pattern: event("migrations_failed"), means: "이관이 실패함", next: `${MIGRATE} 에서 이 줄의 code나 reason(있으면)` },
      migrations_failed_lock: { pattern: eventWith("migrations_failed", '"code":"55P03"'), means: "migrations_failed 가운데 잠금을 제때 얻지 못함(55P03)", next: "그때 데이터베이스에 오래 열린 거래나 다른 이관이 있었는지" },
      migrations_failed_auth: { pattern: eventWith("migrations_failed", '"code":"28P01"'), means: "migrations_failed 가운데 데이터베이스가 비밀번호를 거절함(28P01)", next: "데이터베이스 역할의 비밀번호와 봇에 넣은 값이 같은지" },
    },
  },
  "olive-supervisor": {
    about: "감독의 기동 실패, 장부 고장",
    namespace: "olive-control",
    container: "supervisor",
    phrases: {
      boot_config: { pattern: "^olive supervisor( [^ :]+: 환경 |: boot_failed step=config )", means: "설정을 확인하는 단계에서 실패해 감독이 뜨지 못함(종료 코드 91)", next: `${SUPERVISOR} --previous 에서 이 줄의 환경 이름이나 reason` },
      boot_material: { pattern: "^olive supervisor: boot_failed step=material ", means: "TLS 인증서나 서명 키를 쓸 수 없어 뜨지 못함(종료 코드 92)", next: `${SUPERVISOR} --previous 에서 이 줄의 reason` },
      boot_registry: { pattern: "^olive supervisor: boot_failed step=registry ", means: "실행기 등록표를 읽지 못했거나 거절해 뜨지 못함(종료 코드 93)", next: `${SUPERVISOR} --previous 에서 이 줄의 reason` },
      boot_ledger: { pattern: "^olive supervisor: boot_failed step=ledger ", means: "장부, 보관소, 복원을 준비하는 단계에서 실패해 뜨지 못함(종료 코드 94)", next: `${SUPERVISOR} --previous 에서 이 줄의 reason(open: 이면 장부, _dir: 이면 보관 폴더)` },
      boot_server: { pattern: "^olive supervisor: boot_failed step=server ", means: "서버와 연결을 조립하는 단계에서 실패해 뜨지 못함(종료 코드 95)", next: `${SUPERVISOR} --previous 에서 이 줄의 reason` },
      fatal: { pattern: "^olive supervisor: fatal reason=", means: "도는 중에 고장을 보고 스스로 끝냄(종료 코드 96)", next: `${SUPERVISOR} --previous 에서 이 줄의 reason` },
      fatal_ledger: { pattern: "^olive supervisor: fatal reason=ledger_unwritable( |$)", means: "fatal 가운데 장부에 쓰지 못하게 됨", next: "장부 볼륨의 남은 자리와 노드의 디스크 오류" },
    },
  },
} as const satisfies Readonly<Record<string, Source>>;

export type LogApp = keyof typeof LOG_SOURCES;
export const LOG_APPS = Object.keys(LOG_SOURCES) as LogApp[];
export const isLogApp = (value: unknown): value is LogApp => typeof value === "string" && Object.hasOwn(LOG_SOURCES, value);
export const phrasesOf = (app: LogApp): readonly (Phrase & { readonly name: string })[] => Object.entries<Phrase>(LOG_SOURCES[app].phrases).map(([name, phrase]) => ({ name, ...phrase }));

// 그 앱의 모든 줄. 구절의 0건이 "없었다"인지 "로그를 받지 못했다"인지 이것으로 가른다.
export const linesQuery = (app: LogApp): string => `{namespace="${LOG_SOURCES[app].namespace}",container="${LOG_SOURCES[app].container}"}`;
// 역따옴표 문자열은 이스케이프를 풀지 않아 정규식이 글자 그대로 간다.
export const phraseQuery = (app: LogApp, { pattern }: Pick<Phrase, "pattern">): string => linesQuery(app) + " _msg:~`" + pattern + "`";

// 구절 하나를 센 결과. 0건과 세지 못함은 모양이 다르다.
export type Counted = { readonly lines: number; readonly first: string | null; readonly last: string | null } | { readonly why: string };

export const ZERO_MEANS = "그 창에 그 구절이 없었다는 뜻일 뿐, 그 까닭이 아니라는 근거가 아니다";

// 모델에게 줄 답. 표의 글, 건수, 중계가 준 시각만 있고 로그의 글은 없다.
export function phraseReport(app: LogApp, window: { readonly start: string; readonly end: string }, lines: number, counts: ReadonlyMap<string, Counted>): string {
  const found: string[] = [];
  const zero: string[] = [];
  const unseen: string[] = [];
  for (const { name, means, next } of phrasesOf(app)) {
    const count = counts.get(name)!;
    if ("why" in count) unseen.push(`${name}(${means}): ${count.why}`);
    else if (count.lines === 0) zero.push(`${name}(${means})`);
    else found.push(`있음 ${name} ${count.lines}줄${count.first === null ? "" : `(1분 칸으로 처음 ${count.first}, 마지막 ${count.last})`}: ${means}. 다음에 볼 것: ${next}`);
  }
  return [
    `${app}의 정한 오류 구절을 ${window.start}부터 ${window.end}까지 셌다. 그 창의 이 앱 로그는 모두 ${lines}줄이다.`,
    ...found,
    ...(zero.length === 0 ? [] : [`0건 ${zero.join("; ")}. ${ZERO_MEANS}.`]),
    ...(unseen.length === 0 ? [] : [`세지 못함 ${unseen.join("; ")}. 0건이 아니다. 메모에 "세지 못했다"고 적어라.`]),
  ].join("\n");
}
