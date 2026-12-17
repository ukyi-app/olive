// 장부 사본 작업 진입점(D-266). homelab 차트의 CronJob(ns olive-ledger-copy, 매일 03:30 Asia/Seoul, D-269)이 `bun src/main/ledger-copy.ts`로
// 부른다. 감독 포트에 사본 작업 신원으로 붙어 장부 사본 하나를 받고 대조해 R2에 올리고, 보관 기간이 지난 사본을 지운다
// (src/ledger-copy/job.ts). 장부 볼륨을 붙이지 않고 듣지 않는다. R2 자격은 OLIVE_LEDGER_COPY_R2_DIR의 파일에서만 읽는다(환경·argv에 값 없음).
// 기록은 stdout JSON 한 줄, 종료 코드는 job.ts의 LEDGER_COPY_EXIT다. 작업 폴더는 TMPDIR(차트는 /tmp emptyDir) 아래 새 폴더이고 끝에 지운다.
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { SNAPSHOT_FILE } from "../ledger-copy/fetch.ts";
import { jobSettingsFromEnv, LEDGER_COPY_EXIT, runCopyJob } from "../ledger-copy/job.ts";
import { createR2Store } from "../ledger-copy/store.ts";

async function main(): Promise<never> {
  const env = jobSettingsFromEnv(process.env);
  if (!env.ok) {
    await Bun.write(Bun.stderr, `olive ledger-copy ${pkg.version}: 환경 ${env.name}이(가) ${env.problem === "missing" ? "없다" : "꼴이 틀렸다"}\n`);
    process.exit(LEDGER_COPY_EXIT.settings);
  }
  const outcome = await runCopyJob(env.settings, {
    readText: (path) => Bun.file(path).text(),
    now: Date.now,
    setTimer: (ms, fire) => {
      const handle = setTimeout(fire, ms);
      return () => clearTimeout(handle);
    },
    makeWorkDir: () => mkdtempSync(join(tmpdir(), "olive-ledger-copy-")),
    removeWorkDir: (dir) => {
      try {
        unlinkSync(join(dir, SNAPSHOT_FILE));
      } catch {
        // 받기 전에 끝났으면 파일이 없다.
      }
      try {
        rmdirSync(dir);
      } catch {
        // 남은 폴더는 파드의 emptyDir과 함께 사라진다. 결과(종료 코드)는 바꾸지 않는다.
        console.error("olive ledger-copy: 작업 폴더를 지우지 못했다");
      }
    },
    readBytes: (path) => Bun.file(path).bytes(),
    openStore: createR2Store,
  });
  await Bun.write(Bun.stdout, `${JSON.stringify(outcome.line)}\n`);
  process.exit(outcome.code);
}

if (import.meta.main) await main();
