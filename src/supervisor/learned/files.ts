// 배운 문장의 파일. 결과 폴더 아래 learned/(0700)에 문장마다 파일 하나이고, 이름은 번호, 내용은 문장의 UTF-8 바이트뿐이다. 종류와 근거와 날짜는 장부에 있다.
// 담을 때는 파일이 먼저, 장부가 나중이다: 적히지 못한 파일은 정리가 지우지만 파일 없는 줄은 되살릴 수 없다. 함정: 둘 사이에서 쉬지(await) 않는다. 쉬면 그사이에 돈
// 정리가 방금 쓴 파일을 줄 없는 파일로 보고 지운다.
import { openSubfolder, type SubfolderFiles } from "../memos/files.ts";
import type { FileBackendAnswer, FileBackendOptions } from "../scheduler/result-store-file.ts";
import { LEARN_SENTENCE_BYTES } from "./types.ts";

export const LEARNED_DIR = "learned";

export type LearnedFiles = SubfolderFiles;

export const openLearnedFiles = (resultDir: string, create: (options: FileBackendOptions) => FileBackendAnswer): LearnedFiles => openSubfolder(resultDir, LEARNED_DIR, LEARN_SENTENCE_BYTES, create);
