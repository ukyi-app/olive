// 앞 실행·앞 세대의 세션 폴더 지우기 규칙(설계 4.2, D-264). 제어 쪽(sweepRuns)과 본체 쪽(src/body/sweep.ts)이 이 파일의 sweepRoot 하나를 쓴다.
// 제어 쪽은 새 세대가 처음 뜰 때 조립(runtime.ts)이 본체 포트를 거쳐 한 번 부르고, 본체 쪽 폴더(<본체 폴더>/<실행 이름>)는 지우지 않는다(본체 init의 몫).
//
// - 지우는 것은 뿌리 바로 아래, 이름이 실행 이름(RUN_NAME)이고 남길 이름(keep)이 아니며 링크가 아닌 실제 폴더뿐이다.
//   다른 이름은 건드리지 않는다. 뿌리가 절대 경로가 아니거나 링크이거나 폴더가 아니면, 실행 이름인 항목이 링크이거나 폴더가 아니면
//   아무것도 더 지우지 않은 채 그 이유로 멈춘다(앞서 본 항목은 이미 지웠을 수 있다). 뿌리가 없으면 지울 것이 없다.
// - 폴더 안의 링크는 따라가지 않고 링크 자체만 지운다(fs.rm recursive).
// - 제어 쪽은 지금 세대를 모른다(keep 없음). 부르는 쪽이 이 세대가 아직 실행 폴더를 만들지 않았을 때만 부른다: 한 세대에 띄우기는 한 번이고
//   그 전에 접수를 적으므로(start.ts), 지금 세대에 접수한 실행이 없으면 뿌리 아래의 실행 폴더는 모두 앞 세대의 것이다.
// - 함정: lstat과 rm 사이에 항목이 바뀌는 것은 막지 않는다. 각 뿌리에 쓰는 것은 그 쪽 uid(제어·본체) 하나뿐이고, 부를 때는 core·Claude를
//   띄우기 전이다.
import { lstat, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { RUN_NAME } from "./relay-layout.ts";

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

// 뿌리 하나의 결과. path는 멈춘 자리(뿌리 또는 그 아래 항목)다.
export type RootSweepResult =
  | { readonly ok: true; readonly removed: number; readonly kept: number }
  | { readonly ok: false; readonly reason: SweepRefusal; readonly path: string };

// 제어 쪽 결과. root는 멈춘 뿌리다.
export type SweepResult =
  | { readonly ok: true; readonly removed: number; readonly kept: number }
  | { readonly ok: false; readonly reason: SweepRefusal; readonly root: string };

const code = (error: unknown) => (error as { code?: string } | null)?.code;

// keep: 남길 실행 이름. 본체 쪽은 지금 실행, 제어 쪽은 null이다. kept는 남긴 항목 수(실행 이름이 아닌 것과 keep).
export async function sweepRoot(root: string, keep: string | null): Promise<RootSweepResult> {
  const refuse = (reason: SweepRefusal, path = root): RootSweepResult => ({ ok: false, reason, path });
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
    if (name === keep || !RUN_NAME.test(name)) {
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

// 제어 쪽: 뿌리(실행 폴더 뿌리·중계 폴더 뿌리)를 차례로 지운다. 한 뿌리에서 멈추면 뒤 뿌리는 보지 않는다.
export async function sweepRuns(roots: readonly string[]): Promise<SweepResult> {
  let removed = 0;
  let kept = 0;
  for (const root of roots) {
    const swept = await sweepRoot(root, null);
    if (!swept.ok) return { ok: false, reason: swept.reason, root };
    removed += swept.removed;
    kept += swept.kept;
  }
  return { ok: true, removed, kept };
}
