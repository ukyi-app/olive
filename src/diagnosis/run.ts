// 질문 하나를 결과 하나로 만든다. 모델을 띄우고, 시간과 토큰을 세어 조회를 닫거나 모델을 끝내고, 남은 글과 조회 기록으로 메모를 만든다.
// 모델이 어떻게 끝나든(상한, 죽음, 띄우지 못함) 결과를 낸다.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../contract/v1/index.ts";
import { type ClaudePlan, diagnosisInput, startModel } from "./claude.ts";
import { type Usage, withUsage } from "./failure.ts";
import type { Limits, Stop } from "./limits.ts";
import { buildResult } from "./memo.ts";
import { ModelStream } from "./model-stream.ts";
import { askedCount, readQueries, type QueryRecord, writeState } from "./shared.ts";

export interface DiagnosisOptions {
  readonly question: string;
  // 이 실행만 쓰는 빈 폴더.
  readonly dir: string;
  readonly claudeBin: string;
  readonly connectorBin: string;
  readonly relayUrl: string;
  readonly token: string;
  readonly proxy: string | null;
  readonly limits: Limits;
  // 서면 모델을 끝낸다.
  readonly signal: AbortSignal;
}

export async function diagnose(options: DiagnosisOptions): Promise<Result> {
  const { limits, dir } = options;
  const closesAt = Date.now() + limits.totalMs - limits.memoMs - limits.finishMs;
  const folder = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const runDir = folder("run");
  const plan: ClaudePlan = { ...options, runDir, home: folder("home"), work: folder("work") };

  const stream = new ModelStream(limits);
  let timedOut = false;
  const share = () =>
    writeState(runDir, {
      message: stream.message,
      calls: stream.calls,
      used: stream.used,
      context: stream.context,
      closed: stream.halt ?? stream.close ?? (timedOut ? "time" : null),
      closesAt,
      limits,
    });
  // 연결기가 뜨기 전에 있어야 한다.
  share();
  // 모델이 뜬 뒤의 쓰기는 던지지 않는다: 줄을 읽다가 던지면 남은 출력을 읽지 못해 뒤에 온 추가 과금 표시를 놓치고, 타이머에서 던지면 메모 없이 죽는다.
  // 쓰지 못한 동안 연결기는 새 부름이 세어진 것을 보지 못해 조회하지 않는다.
  const update = () => {
    try {
      share();
    } catch {
      // 상태가 다음에 바뀔 때 다시 쓴다.
    }
  };

  let hardStop = false;
  // 이 프로그램이 모델을 멈추기 전에 읽지 못한 줄이 있다. 멈춘 뒤의 마지막 줄은 끊긴 것이 보통이라 세지 않는다.
  let missed = false;
  const model = startModel(plan, diagnosisInput(options.question, new Date()), {
    graceMs: limits.graceMs,
    onLine: (line) => {
      const stopped = stream.halt !== null || hardStop;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        missed ||= !stopped;
        return false;
      }
      const before = [stream.message, stream.calls.length, stream.halt, stream.close, stream.output].join();
      const known = stream.push(event);
      if ([stream.message, stream.calls.length, stream.halt, stream.close, stream.output].join() !== before) update();
      if (stream.halt !== null) model?.stop();
      missed ||= !known && !stopped;
      return known;
    },
  });
  let ok = false;
  // 모델은 스스로 끝났는데 그 출력의 끝을 보지 못했거나 읽지 못한 줄이 있다. 읽은 글과 조회 기록은 그대로 싣고 끝나지 않은 메모로 낸다.
  let unread = false;
  if (model !== null) {
    const closing = setTimeout(() => {
      timedOut = true;
      update();
    }, closesAt - Date.now());
    const hard = setTimeout(() => {
      hardStop = true;
      model.stop();
    }, closesAt + limits.memoMs - Date.now());
    const abort = () => model.stop();
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    const end = await model.ended;
    ok = end.ok;
    unread = end.ok && !end.whole;
    clearTimeout(closing);
    clearTimeout(hard);
    options.signal.removeEventListener("abort", abort);
  }

  let queries: QueryRecord[] = [];
  let queriesRead = false;
  try {
    queries = readQueries(runDir);
    queriesRead = true;
  } catch {
    // 기록을 읽지 못해도 모델의 글은 낸다. 본 곳은 "없음"이 되고 요약 앞에 보지 못했다고 붙는다.
  }
  const refused = queries.find(({ outcome }) => outcome === "refused")?.code as Stop | undefined;
  const exit = ok ? "ok" : "failed";
  const stop = stream.halt ?? (hardStop ? "time" : null) ?? stream.reason(exit) ?? refused ?? (stream.message === 0 && !unread ? "model_unavailable" : null);
  // 이 프로그램이 끝낸 모델의 끝은 계정의 실패가 아니다.
  const failure = stream.halt !== null || hardStop || options.signal.aborted ? null : stream.verdict(exit);
  const complete = ok && !unread && stream.halt === null && stream.settled && stream.ended && stream.memo.trim() !== "";
  // 추가 과금으로 돈 답은 싣지 않는다. 조회 기록은 연결기가 적은 것이라 남긴다.
  const text = stream.halt === "usage_credits" ? "" : stream.memo;
  const result = buildResult({ text, queries, stop, complete, unread, dropped: stream.dropped, otherModel: stream.otherModel, failure, forbidden: [options.token], limits });
  // 읽지 못한 줄에 응답의 시작이 있었을 수 있다. 응답을 하나도 보지 못했으면 쓴 토큰이 0이라고 말할 근거가 없다.
  const counted = !unread && !missed && !stream.uncounted;
  const usage: Usage = {
    used: counted && stream.message > 0 ? stream.used : null,
    responses: counted ? stream.message : null,
    output: counted && stream.message > 0 ? stream.output : null,
    // 상한에 걸려 중계에 묻지 않은 부름은 세지 않는다.
    // 도중에 끊긴 부름은 기록을 남기지 못해, 중계에 몇 번 물었는지 알 수 없다.
    queries: queriesRead && queries.length === stream.calls.length ? askedCount(queries) : null,
    stop,
  };
  return withUsage(result, usage);
}
