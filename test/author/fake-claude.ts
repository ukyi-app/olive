// 시험용 가짜 Claude Code. 받은 것을 기록 파일에 한 줄로 더하고(줄 수가 불린 횟수다), 정해 둔 걸음대로 표준 출력에 낸다. 줄의 꼴은 stream-events.ts에 있다.
// 인자: <대본 JSON 파일> <기록 파일> <Claude Code의 인자…>
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

// 줄에 적으면 --session-id로 받은 값과 자격 값으로 바뀐다.
export const SESSION = "{SESSION}";
export const TOKEN = "{TOKEN}";
// 줄에 적으면 표준 입력의 batch_id로 바뀐다(격리 읽기의 자료에만 있다).
export const BATCH = "{BATCH}";
// 줄에 적으면 표준 입력의 bundle_digest로 바뀐다(리뷰의 자료에만 있다).
export const DIGEST = "{DIGEST}";

export type Step =
  | { readonly line: object }
  // 줄바꿈 없이 글자 a를 이만큼 낸다.
  | { readonly flood: number }
  // stubborn은 SIGTERM을 듣지 않는다.
  | { readonly hang: "polite" | "stubborn" }
  // 표준 출력을 쥔 자식을 남긴다.
  | { readonly orphanMs: number }
  // 작업 폴더의 파일 하나를 쓴다.
  | { readonly write: string; readonly text: string }
  | { readonly exit: number };

export interface Started {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: string;
  readonly cwd: string;
  readonly pid: number;
}

if (import.meta.main) {
  const [scriptFile, noteFile, ...argv] = process.argv.slice(2) as [string, string, ...string[]];
  const started: Started = { argv, env: process.env as Record<string, string>, stdin: await Bun.stdin.text(), cwd: process.cwd(), pid: process.pid };
  appendFileSync(noteFile, `${JSON.stringify(started)}\n`);
  const session = argv[argv.indexOf("--session-id") + 1]!;
  const batch = /^batch_id: (\S+)$/m.exec(started.stdin)?.[1] ?? "";
  const digest = /^bundle_digest: (\S+)$/m.exec(started.stdin)?.[1] ?? "";
  for (const step of JSON.parse(readFileSync(scriptFile, "utf8")) as Step[]) {
    if ("line" in step) await Bun.write(Bun.stdout, `${JSON.stringify(step.line).replaceAll(SESSION, session).replaceAll(TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN!).replaceAll(BATCH, batch).replaceAll(DIGEST, digest)}\n`);
    else if ("flood" in step) await Bun.write(Bun.stdout, "a".repeat(step.flood));
    else if ("orphanMs" in step) Bun.spawn(["/bin/sleep", String(step.orphanMs / 1000)], { stdin: "ignore", stdout: "inherit", stderr: "ignore" }).unref();
    else if ("write" in step) writeFileSync(step.write, step.text);
    else if ("exit" in step) process.exit(step.exit);
    else {
      if (step.hang === "stubborn") process.on("SIGTERM", () => {});
      await new Promise(() => setInterval(() => {}, 1_000));
    }
  }
  process.exit(0);
}
