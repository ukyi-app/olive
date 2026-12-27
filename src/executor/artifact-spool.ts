// 감독이 받았다고 확인하기 전의 결과 묶음 원본. 보고 ID마다 파일 하나이고, 보고를 장부에 적기 전에 쓴다.
// 실행기 저장소의 하위 폴더지만 장부(store.ts)의 기록 꼴과는 상관없다: 이 폴더를 모르는 판도 저장소를 그대로 연다.
// 폴더는 처음 쓸 때 만든다. 결과 묶음을 내지 않는 역할의 저장소에는 생기지 않는다.
import { readFileSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { removeDurable, syncDir, writeDurable } from "./store.ts";

export interface ArtifactSpool {
  // 디스크에 내린 뒤 돌아온다. 못 쓰면 거절한다.
  put(reportId: string, bytes: Uint8Array): Promise<void>;
  // 없거나 읽지 못하면 null.
  read(reportId: string): Uint8Array | null;
  // keep이 거짓인 원본과 쓰다 끊긴 임시 파일을 지운다. 남은 것이 있으면 거절한다.
  prune(keep: (reportId: string) => boolean): Promise<void>;
}

export function createArtifactSpool(storeDir: string): ArtifactSpool {
  const dir = join(storeDir, "artifacts");
  let rooted = false;
  return {
    async put(reportId, bytes) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // 폴더의 이름이 저장소에 남지 않으면 안의 원본도 함께 사라진다. 앞 프로세스가 내렸는지 모르므로 폴더가 있어도 한 번은 내린다.
      if (!rooted) await syncDir(storeDir);
      rooted = true;
      await writeDurable(join(dir, reportId), bytes);
    },
    read(reportId) {
      try {
        return new Uint8Array(readFileSync(join(dir, reportId)));
      } catch {
        return null;
      }
    },
    async prune(keep) {
      const names = await readdir(dir).catch((error: { code?: unknown }) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      // 임시 이름은 보고 ID로 시작한다. 쓰는 중인 보고의 임시 파일을 지우지 않게 같은 ID로 묻는다.
      for (const name of names) if (!keep(name.split(".")[0]!)) await removeDurable(join(dir, name));
    },
  };
}
