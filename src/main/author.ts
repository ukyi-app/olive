// 작성 역할 프로그램의 진입점(역할 이미지의 /opt/olive/olive-author). 실행기의 대리가 역할 프로필대로 띄운다.
// 표준 입력으로 부탁의 바이트를 받고, 표준 출력에 계약 v1의 결과 JSON 하나를 쓰고 0으로 끝난다. 부탁이 틀렸거나 검증이 실패해도 같다.
// 변경 묶음은 통과한 때만 BUNDLE_FILE에 남긴다. 인자는 셋이다: Claude Code 실행 파일, 작업 볼륨의 뿌리, 대리의 링크 폴더(절대 경로).
// 꼭 있어야 하는 환경은 넷이다: 자격, 자격의 방식, 모델 중계의 주소, 출구 프록시. 없어도 되는 것은 switches.ts의 둘이다. 값은 어디에도 찍지 않는다.
import { isAbsolute } from "node:path";
import { runRole } from "../author/run.ts";
import { switchesFrom } from "../author/switches.ts";
import { bodyProxyFromEnv, CREDENTIAL_ENV, PROXY_ENV } from "../body/config.ts";
import { relayUrlFrom } from "../diagnosis/settings.ts";
import { BUNDLE_FILE } from "../executor/bundle-file.ts";

const AUTH_ENV = "OLIVE_AUTHOR_AUTH";
const RELAY_ENV = "OLIVE_MODEL_RELAY_URL";

// 진단 역할과 같은 뜻의 같은 번호다. 130: 설정이 틀렸다. 132: 뜻밖의 오류로 결과를 만들지 못했다. 143: 끝내라는 신호를 받았다.
export const AUTHOR_EXIT = { config: 130, failed: 132, stopped: 143 } as const;

const fail = (code: number, reason: string): never => {
  console.error(`olive author: ${reason}`);
  process.exit(code);
};

async function main(): Promise<void> {
  const [claudeBin, workRoot, linkDir, ...rest] = process.argv.slice(2);
  if (claudeBin === undefined || workRoot === undefined || linkDir === undefined || rest.length > 0 || ![claudeBin, workRoot, linkDir].every(isAbsolute)) return fail(AUTHOR_EXIT.config, "인자가 틀렸다");
  // 구독만 받는다. API 키 방식은 여기서 끝난다.
  const method = process.env[AUTH_ENV];
  if (method !== "subscription") return fail(AUTHOR_EXIT.config, `환경 ${AUTH_ENV}이(가) 없거나 틀렸다`);
  const relayUrl = relayUrlFrom(process.env[RELAY_ENV]);
  if (relayUrl === null) return fail(AUTHOR_EXIT.config, `환경 ${RELAY_ENV}이(가) 없거나 틀렸다`);
  const token = process.env[CREDENTIAL_ENV];
  if (token === undefined || token === "") return fail(AUTHOR_EXIT.config, `환경 ${CREDENTIAL_ENV}이(가) 없다`);
  const proxy = bodyProxyFromEnv(process.env);
  if (proxy.kind !== "set") return fail(AUTHOR_EXIT.config, `환경 ${PROXY_ENV}이(가) 없거나 틀렸다`);
  // Bun의 fetch는 proxy 옵션보다 이것을 먼저 따라 프록시를 건너뛴다.
  if (["NO_PROXY", "no_proxy"].some((name) => process.env[name] !== undefined)) return fail(AUTHOR_EXIT.config, "환경 NO_PROXY가 있다");
  const read = switchesFrom(process.env);
  if (!read.ok) return fail(AUTHOR_EXIT.config, `환경 ${read.name}이(가) 틀렸다`);

  const stop = new AbortController();
  // 신호는 열린 표준 입력의 읽기를 깨우지 않는다. 아직 시작한 일이 없으니 정리 없이 끝낸다.
  const stopped = new Promise<null>((done) => stop.signal.addEventListener("abort", () => done(null), { once: true }));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop.abort());
  const input = await Promise.race([Bun.stdin.bytes(), stopped]);
  if (input === null) return fail(AUTHOR_EXIT.stopped, "끝내라는 신호를 받았다");
  const result = await runRole({ input, claudeBin, workRoot, bundleFile: BUNDLE_FILE, hidden: [linkDir], auth: { method, token }, relayUrl, proxy: proxy.url, signal: stop.signal, ...read.switches });
  if (stop.signal.aborted) return fail(AUTHOR_EXIT.stopped, "끝내라는 신호를 받았다");
  await Bun.write(Bun.stdout, JSON.stringify(result));
  process.exit(0);
}

// 오류의 글에는 경로나 값이 들 수 있어 이름만 남긴다.
if (import.meta.main) await main().catch((error: unknown) => fail(AUTHOR_EXIT.failed, `결과를 만들지 못했다(${error instanceof Error ? error.name : "unknown"})`));
