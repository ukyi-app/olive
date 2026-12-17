// 앞 실행의 본체 쪽 세션 폴더 지우기(D-264의 본체 쪽). 본체 init이 자격을 받아 지금 실행 이름을 안 뒤, 그 실행의 폴더를 만들기 전에 한 번 부른다.
// 제어 쪽(src/session/sweep.ts)과 같은 판단을 쓴다. 다른 점은 하나다: 본체 init은 세대를 모르므로 지금 실행(자격 소켓이 있던 실행 폴더
// 이름)을 남기고 나머지를 앞 실행의 것으로 본다. 한 본체 컨테이너에는 본체 init이 하나이고 그 실행은 하나다.
//
// - 지우는 것은 뿌리 바로 아래, 이름이 실행 이름(RUN_NAME)이고 지금 실행이 아니며 링크가 아닌 실제 폴더뿐이다. 다른 이름은 건드리지 않는다.
// - 뿌리가 절대 경로가 아니거나 링크이거나 폴더가 아니면, 실행 이름인 항목이 링크이거나 폴더가 아니면 아무것도 더 지우지 않은 채 그 이유로
//   멈춘다(앞서 본 항목은 이미 지웠을 수 있다). 뿌리가 없으면 지울 것이 없다.
// - 폴더 안의 링크는 따라가지 않고 링크 자체만 지운다(fs.rm recursive).
// - 함정: lstat과 rm 사이에 항목이 바뀌는 것은 막지 않는다. 이 뿌리에 쓰는 것은 본체 uid뿐이고, 부를 때는 Claude를 띄우기 전이다.
import { lstat, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { RUN_NAME } from "../session/relay-layout.ts";

export type SweepRefusal =
  // 뿌리가 절대 경로가 아니거나, 링크이거나, 폴더가 아니다.
  | "root_not_directory"
  // 뿌리를 보거나 읽지 못했다(없음 밖의 오류).
  | "root_unreadable"
  // 실행 이름인 항목이 링크다.
  | "symlink"
  // 실행 이름인 항목이 폴더가 아니다.
  | "not_directory"
  // 지우거나 보지 못했다.
  | "remove_failed";

export type SweepResult =
  | { readonly ok: true; readonly removed: number; readonly kept: number }
  | { readonly ok: false; readonly reason: SweepRefusal; readonly path: string };

const code = (error: unknown) => (error as { code?: string } | null)?.code;

export async function sweepEarlierRuns(root: string, current: string): Promise<SweepResult> {
  const refuse = (reason: SweepRefusal, path = root): SweepResult => ({ ok: false, reason, path });
  if (!isAbsolute(root)) return refuse("root_not_directory");
  let names: string[];
  try {
    const info = await lstat(root);
    if (info.isSymbolicLink() || !info.isDirectory()) return refuse("root_not_directory");
    names = await readdir(root);
  } catch (error) {
    if (code(error) === "ENOENT") return { ok: true, removed: 0, kept: 0 };
    return refuse("root_unreadable");
  }
  let removed = 0;
  let kept = 0;
  for (const name of names.sort()) {
    if (name === current || !RUN_NAME.test(name)) {
      kept++;
      continue;
    }
    const path = join(root, name);
    // 이름이 RUN_NAME이면 뿌리 밖을 가리킬 수 없다. 그 전제를 지우기 직전에 다시 본다.
    if (relative(root, path) !== name) return refuse("remove_failed", path);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return refuse("symlink", path);
      if (!info.isDirectory()) return refuse("not_directory", path);
      await rm(path, { recursive: true, force: false });
    } catch {
      return refuse("remove_failed", path);
    }
    removed++;
  }
  return { ok: true, removed, kept };
}
