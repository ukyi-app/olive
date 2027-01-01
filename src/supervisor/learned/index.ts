// 배운 문장의 부품을 묶어 조립(runtime/boot.ts)에 넘긴다. 정리는 켜는 값과 상관없이 있고, 나머지는 켠 감독에서 부품이 있을 때만 있다.
import type { ToolHandler } from "../dispatch/tool-calls.ts";
import type { StoreSweepPorts } from "../runtime/store-sweeps.ts";
import { createLearnedSearch, type LearnedSearch } from "./answer.ts";
import { type AnswerLearned, createLearnedAnswer } from "./bundle.ts";
import { createLearnTool } from "./learn-tool.ts";
import { createLearnedSweep, type LearnedMerged } from "./sweep.ts";
import type { LearnedPorts } from "./types.ts";

export interface Learned {
  readonly sweep: NonNullable<StoreSweepPorts["memos"]>;
  readonly tool: Readonly<Record<string, ToolHandler>> | undefined;
  readonly search: LearnedSearch | undefined;
  readonly answer: AnswerLearned | undefined;
  readonly served: ((runId: string) => boolean) | undefined;
  readonly stop: () => void;
}

// 병합된 글을 읽는 부품이 없는 감독. 늘 모름이라 병합된 문장의 파일도, 글 없는 번호의 줄도 남는다.
const UNREAD: LearnedMerged = { onMain: () => null, inEdition: () => null };

export function createLearned({ enabled, ...ports }: LearnedPorts & { readonly enabled: boolean }): Learned {
  const { ledger, files } = ports;
  const tool = enabled ? createLearnTool(ports) : undefined;
  const answers = enabled ? createLearnedSearch({ ...ports, serve: tool?.serve }) : undefined;
  const answer = enabled ? createLearnedAnswer(ports) : undefined;
  return {
    sweep: {
      run: createLearnedSweep({ ledger, files, merged: answers?.merged ?? UNREAD }),
      // 참이면 더 부르지 않아도 된다: 끈 감독이고 줄과 파일이 하나도 없음을 확인했다. 모르면 거짓이다. 줄이 있는지는 때와 상관없어 시계를 읽지 않는다.
      finished() {
        if (enabled) return false;
        const index = ledger.peekLearned({ now: 1 });
        return index.known && index.value.entries.length === 0 && files.list()?.length === 0;
      },
    },
    tool: tool?.handlers,
    search: answers?.search,
    answer,
    served: tool?.served,
    stop: () => answers?.stop(),
  };
}
