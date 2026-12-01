// 감독 TLS 재료(leaf·키·신뢰 묶음)의 주기 다시 읽기. 조립(boot.ts)이 서버를 연 뒤 띄우고 끝 차례에서 멈춘다. 설명은 boot.md "TLS 재료 다시 읽기"다.
// 이 파일은 차례와 기록만 정한다. 판정과 바꾸기는 서버의 reloadMaterial(tls-server.ts의 replaceMaterial)이 한 번에 한다.
//
// 이 파일이 지키는 것:
// 1. 한 번에 하나만 돈다. 다음 읽기의 타이머는 앞 읽기가 끝난 뒤에 건다(읽기가 늦어도 겹치지 않는다).
// 2. 멈춘 뒤(stop) 또는 끝 차례 중(stopping)에는 읽지 않고, 읽은 뒤에도 그 사이 멈췄으면 서버에 넘기지 않고 타이머를 다시 걸지 않는다.
// 3. 세 파일 가운데 하나라도 읽지 못하면 서버를 부르지 않는다: 옛 재료가 통째로 남는다(D-210). 경보를 남기고 다음 주기에 다시 읽는다.
// 4. 같은 내용이면 기록하지 않는다(주기마다 한 줄이 쌓이지 않게). 바꿨거나 받지 않았으면 한 줄을 남긴다.
import type { RawTlsMaterial } from "../../transport/tls-policy.ts";
import type { MaterialReload } from "../transport/server.ts";

// 주기 60초의 근거. 좁아진 신뢰 묶음(ConfigMap)은 kubelet 동기화(기본 1분 안팎) 뒤 파일에 보이고 이 주기 안에 읽혀, 바뀐 뒤
// 대략 1~2분에 적용된다(D-211). 그 창은 보안 경로가 아니다: 키 유출 때의 빠른 차단은 등록표 폐기가 맡는다. leaf 갱신은 만료 240h 전이라
// 이 주기의 몇 배가 걸려도 된다. 더 줄이면 파일 읽기와 판정(서명 확인)만 늘고 적용 시각은 kubelet 쪽이 정한다.
export const MATERIAL_RELOAD_EVERY_MS = 60_000;

export type MaterialRead = { readonly ok: true; readonly material: RawTlsMaterial } | { readonly ok: false; readonly file: string; readonly reason: string };

export interface MaterialReloadPorts {
  readonly everyMs: number;
  // ms 뒤에 fire를 한 번 부른다. 돌려준 함수는 취소다.
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 세 파일을 읽는다. 하나라도 읽지 못하면 처음 걸린 파일의 이름과 사유(값은 싣지 않는다).
  readonly read: () => Promise<MaterialRead>;
  readonly reload: (material: RawTlsMaterial) => MaterialReload;
  // 끝 차례가 시작됐는가.
  readonly stopping: () => boolean;
  // 한 줄 기록. 던져도 무시한다.
  readonly log: (event: string, fields: Readonly<Record<string, string | number | null>>) => void;
}

export interface MaterialReloader {
  // 걸린 타이머를 취소하고 진행 중인 읽기의 결과를 버린다. 몇 번 불러도 같다.
  stop(): void;
}

export function startMaterialReload(ports: MaterialReloadPorts): MaterialReloader {
  let stopped = false;
  let cancel: (() => void) | null = null;
  const halted = () => stopped || ports.stopping();
  const log = (event: string, fields: Readonly<Record<string, string | number | null>>) => {
    try {
      ports.log(event, fields);
    } catch {
      // 기록 실패는 다시 읽기에 영향을 주지 않는다.
    }
  };
  const alert = (reason: string) => log("material_reload_alert", { reason });

  const arm = () => {
    if (halted()) return;
    try {
      cancel = ports.setTimer(ports.everyMs, () => {
        cancel = null;
        void once().then(arm, () => {
          alert("threw");
          arm();
        });
      });
    } catch {
      // 타이머를 걸지 못하면 다시 읽기가 멈춘다. 옛 재료의 만료 뒤에는 새 연결이 no_material로 거절된다.
      cancel = null;
      alert("timer_unarmed");
    }
  };

  const once = async (): Promise<void> => {
    if (halted()) return;
    const read = await ports.read();
    if (halted()) return;
    if (!read.ok) return alert(`${read.file}:${read.reason}`);
    let outcome: MaterialReload;
    try {
      outcome = ports.reload(read.material);
    } catch {
      return alert("reload_threw");
    }
    if (outcome.kind === "replaced") log("material_reloaded", { notAfter: outcome.notAfter, closed: outcome.closed });
    else if (outcome.kind === "rejected") alert(outcome.reason);
  };

  arm();
  return {
    stop: () => {
      stopped = true;
      const pending = cancel;
      cancel = null;
      try {
        pending?.();
      } catch {
        // 취소하지 못한 타이머가 늦게 불려도 stopped가 읽기를 막는다.
      }
    },
  };
}
