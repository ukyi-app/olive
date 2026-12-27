// 로그와 경보에 실을 수 없는 계정 별칭. 별칭의 꼴은 토큰에도 맞아, 별칭 자리에 잘못 적은 비밀이 1분마다의 상태 줄(watch.ts)로 나갈 수 있다.
// 등록(registry.ts)은 이런 이름을 거절하고, 상태 줄은 장부에만 남은 것을 HIDDEN_NAME 한 줄로 합친다. 둘 이상이 합쳐지면 둘째의 잠김이 바깥에 보이지 않으므로
// 새로 등록하게 두지 않는다. homelab 차트의 스키마는 이 가운데 별칭 글자로 닿는 앞머리만 옮겨 먼저 거절한다.
import { scanText } from "../../secret-scan/scan.ts";

export const HIDDEN_NAME = "hidden";
// 비밀 앞에 다른 글자가 붙으면 검사기의 앞 경계에 걸리지 않으므로, 앞을 한 글자씩 뗀 나머지도 본다. 부르는 쪽이 이름의 꼴(32자까지)을 먼저 보므로 32번 안이다.
export const looksSecret = (name: string): boolean => Array.from(name, (_, at) => name.slice(at)).some((rest) => scanText(rest).verdict !== "clean");
