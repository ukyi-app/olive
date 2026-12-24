// 진단 역할 프로그램의 진입점(역할 이미지의 /opt/olive/olive-diagnosis). 실행기의 대리가 역할 프로필대로 띄운다.
// 표준 입력으로 질문 바이트를 받고, 표준 출력에 계약 v1의 결과 JSON 하나를 쓰고 0으로 끝난다. 상한에 닿거나 모델이 죽어도 같다.
// 인자는 둘이다: Claude Code 실행 파일과 연결기 실행 파일(절대 경로). 작업 폴더는 이 실행만 쓰는 빈 폴더여야 한다.
// 환경은 셋이다: 관측 중계의 주소, 자격, 있으면 출구 프록시. 값은 어디에도 찍지 않는다.
import { isAbsolute } from "node:path";
import { bodyProxyFromEnv, CREDENTIAL_ENV, PROXY_ENV } from "../body/config.ts";
import { LIMITS } from "../diagnosis/limits.ts";
import { QUESTION_MAX_BYTES, relayUrlFrom, RELAY_ENV } from "../diagnosis/settings.ts";
import { diagnose } from "../diagnosis/run.ts";

// 130: 설정이 틀렸다. 131: 질문이 비었거나 너무 길다. 132: 뜻밖의 오류로 결과를 만들지 못했다. 143: 끝내라는 신호를 받았다.
export const DIAGNOSIS_EXIT = { config: 130, question: 131, failed: 132, stopped: 143 } as const;

const fail = (code: number, reason: string): never => {
  console.error(`olive diagnosis: ${reason}`);
  process.exit(code);
};

async function main(): Promise<void> {
  const [claudeBin, connectorBin, ...rest] = process.argv.slice(2);
  if (claudeBin === undefined || connectorBin === undefined || rest.length > 0 || !isAbsolute(claudeBin) || !isAbsolute(connectorBin)) return fail(DIAGNOSIS_EXIT.config, "인자가 틀렸다");
  const relayUrl = relayUrlFrom(process.env[RELAY_ENV]);
  if (relayUrl === null) return fail(DIAGNOSIS_EXIT.config, `환경 ${RELAY_ENV}이(가) 없거나 틀렸다`);
  const token = process.env[CREDENTIAL_ENV];
  if (token === undefined || token === "") return fail(DIAGNOSIS_EXIT.config, `환경 ${CREDENTIAL_ENV}이(가) 없다`);
  const proxy = bodyProxyFromEnv(process.env);
  if (proxy.kind === "refused") return fail(DIAGNOSIS_EXIT.config, `환경 ${PROXY_ENV}이(가) 틀렸다(${proxy.problem})`);

  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop.abort());
  const bytes = await Bun.stdin.bytes();
  if (bytes.length === 0 || bytes.length > QUESTION_MAX_BYTES) return fail(DIAGNOSIS_EXIT.question, "질문의 크기가 틀렸다");
  // 앞의 U+FEFF도 질문의 글이다.
  const question = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const result = await diagnose({ question, dir: process.cwd(), claudeBin, connectorBin, relayUrl, token, proxy: proxy.kind === "set" ? proxy.url : null, limits: LIMITS, signal: stop.signal });
  if (stop.signal.aborted) return fail(DIAGNOSIS_EXIT.stopped, "끝내라는 신호를 받았다");
  await Bun.write(Bun.stdout, JSON.stringify(result));
  process.exit(0);
}

// 오류의 글에는 경로나 값이 들 수 있어 이름만 남긴다.
if (import.meta.main) await main().catch((error: unknown) => fail(DIAGNOSIS_EXIT.failed, `결과를 만들지 못했다(${error instanceof Error ? error.name : "unknown"})`));
