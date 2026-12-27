// 격리 읽기 역할 프로그램의 진입점(역할 이미지의 /opt/olive/olive-reader). 실행기의 대리가 역할 프로필대로 띄운다.
// 표준 입력으로 부탁의 바이트를 받고, 표준 출력에 계약 v1의 결과 JSON 하나를 쓰고 0으로 끝난다. 부탁이 틀렸거나, 글을 모으지 못했거나, 모델의 답을 버렸어도 같다.
// 인자는 둘이다: Claude Code 실행 파일, 새로 만들 실행 폴더(절대 경로). 환경은 넷이다: 자격, 자격의 방식, 모델 중계의 주소, 출구 프록시. 값은 어디에도 찍지 않는다.
import { isAbsolute } from "node:path";
import { bodyProxyFromEnv, CREDENTIAL_ENV, PROXY_ENV } from "../body/config.ts";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import { runRole } from "../reader/run.ts";

const AUTH_ENV = "OLIVE_READER_AUTH";
const RELAY_ENV = "OLIVE_MODEL_RELAY_URL";

// 다른 역할과 같은 뜻의 같은 번호다. 130: 설정이 틀렸다. 132: 뜻밖의 오류로 결과를 만들지 못했다. 143: 끝내라는 신호를 받았다.
export const READER_EXIT = { config: 130, failed: 132, stopped: 143 } as const;

const fail = (code: number, reason: string): never => {
  console.error(`olive reader: ${reason}`);
  process.exit(code);
};

async function main(): Promise<void> {
  const [claudeBin, stateDir, ...rest] = process.argv.slice(2);
  if (claudeBin === undefined || stateDir === undefined || rest.length > 0 || ![claudeBin, stateDir].every(isAbsolute)) return fail(READER_EXIT.config, "인자가 틀렸다");
  // 구독만 받는다. API 키 방식은 여기서 끝난다.
  const method = process.env[AUTH_ENV];
  if (method !== "subscription") return fail(READER_EXIT.config, `환경 ${AUTH_ENV}이(가) 없거나 틀렸다`);
  const relayUrl = relayUrlFrom(process.env[RELAY_ENV]);
  if (relayUrl === null) return fail(READER_EXIT.config, `환경 ${RELAY_ENV}이(가) 없거나 틀렸다`);
  const token = process.env[CREDENTIAL_ENV];
  if (token === undefined || token === "") return fail(READER_EXIT.config, `환경 ${CREDENTIAL_ENV}이(가) 없다`);
  const proxy = bodyProxyFromEnv(process.env);
  if (proxy.kind !== "set") return fail(READER_EXIT.config, `환경 ${PROXY_ENV}이(가) 없거나 틀렸다`);
  // Bun의 fetch는 proxy 옵션보다 이것을 먼저 따라 프록시를 건너뛴다.
  if (["NO_PROXY", "no_proxy"].some((name) => process.env[name] !== undefined)) return fail(READER_EXIT.config, "환경 NO_PROXY가 있다");

  const stop = new AbortController();
  // 신호는 열린 표준 입력의 읽기를 깨우지 않는다. 아직 시작한 일이 없으니 정리 없이 끝낸다.
  const stopped = new Promise<null>((done) => stop.signal.addEventListener("abort", () => done(null), { once: true }));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop.abort());
  const input = await Promise.race([Bun.stdin.bytes(), stopped]);
  if (input === null) return fail(READER_EXIT.stopped, "끝내라는 신호를 받았다");
  const result = await runRole({ input, claudeBin, stateDir, auth: { method, token }, relayUrl, proxy: proxy.url, signal: stop.signal });
  if (stop.signal.aborted) return fail(READER_EXIT.stopped, "끝내라는 신호를 받았다");
  await Bun.write(Bun.stdout, JSON.stringify(result));
  process.exit(0);
}

// 오류의 글에는 경로나 값이 들 수 있어 이름만 남긴다.
if (import.meta.main) await main().catch((error: unknown) => fail(READER_EXIT.failed, `결과를 만들지 못했다(${error instanceof Error ? error.name : "unknown"})`));
