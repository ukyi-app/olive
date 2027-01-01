import { expect } from "bun:test";

interface Copy {
  readonly from: string | null;
  readonly exclude: readonly string[];
  // --from과 --exclude 밖의 깃발. 모드나 소유자를 바꾸면 검사한 파일과 달라진다.
  readonly other: readonly string[];
  readonly sources: readonly string[];
  readonly target: string;
}

export function copies(lines: readonly string[]): Copy[] {
  return lines.filter((line) => /^COPY\b/i.test(line)).map((line) => {
    const words = line.split(/\s+/).slice(1);
    const flags = words.filter((word) => word.startsWith("--"));
    const paths = words.filter((word) => !word.startsWith("--"));
    const values = (name: string) => flags.filter((flag) => flag.startsWith(`${name}=`)).map((flag) => flag.slice(name.length + 1));
    return {
      from: values("--from")[0] ?? null,
      exclude: values("--exclude"),
      other: flags.filter((flag) => !/^--(?:from|exclude)=/.test(flag)),
      sources: paths.slice(0, -1),
      target: paths.at(-1)!,
    };
  });
}

// 역할 이미지의 최종 파일을 쌓는 줄. 판마다 바뀌는 프로그램이 큰 층에 섞이면 배포마다 그 층이 통째로 새로 쌓인다.
// - 큰 층이 빼는 것은 프로그램 파일 하나이고, 바로 그 파일만 다음 층이 옮긴다. 폴더를 빼면 그 폴더의 모드가 바뀐다.
// - 파일은 모두 검사 단계에서 오고, 그 뒤에 붙는 것은 run-check를 빌드에 잇는 작은 파일 하나(link)다.
export function expectProgramLayer(lines: readonly string[], program: string, link: string | null): void {
  const checked = { from: "image-check", other: [] };
  expect(copies(lines)).toEqual([
    { ...checked, exclude: [program.slice(1)], sources: ["/rootfs/"], target: "/" },
    { ...checked, exclude: [], sources: [`/rootfs${program}`], target: program },
    ...(link === null ? [] : [{ from: "run-check", exclude: [], other: [], sources: [link], target: link }]),
  ]);
  // 최종 파일을 고치는 다른 줄은 파일을 새 층에 다시 적는다.
  expect(lines.filter((line) => /^(?:ADD|RUN|WORKDIR)\b/i.test(line))).toEqual([]);
}

// image-check가 컴파일 단계에서 받아 /rootfs에 놓는 파일의 최종 경로. 여기 있고 따로 옮기지 않는 것은 큰 층에 들어간다.
// 단계는 번호로도 부를 수 있어 이름과 함께 컴파일한 것을 두는 폴더(out)로도 찾는다.
export function builtPrograms(lines: readonly string[], build: string): string[] {
  return copies(lines).filter(({ from, sources }) => from === build || sources.some((path) => /^\/?out(?:\/|$)/.test(path))).map(({ target }) => target.replace(/^\/rootfs/, ""));
}
