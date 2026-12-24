// 본체 init(본체 컨테이너의 PID 1)의 종료 코드. 이 표가 한 원천이고 README "본체 init(본체 쪽)"의 표가 같아야 한다(test/body/exit.test.ts).
// 기동 실패는 종료 코드로 가르고 다시 띄우기는 kubelet의 재시작 지연에 맡긴다(J6). 본체가 끝나거나 혼자 다시 뜬 것을 감독에
// 알리는 일은 제어 쪽(세션 실행기)이 한다(report_session_broken, SE4).
// 81은 다른 진입점과 같은 뜻(설정)이다. 나머지는 101~109와 117로 다른 진입점의 코드와 겹치지 않는다(test/body/exit.test.ts).
export const BODY_EXIT = {
  // SIGTERM·SIGINT로 끝냈다(Claude를 띄웠으면 SIGTERM, 유예 뒤 SIGKILL로 끝낸 뒤).
  stopped: 0,
  // 인자가 없거나 틀렸거나, 출구 프록시 환경의 꼴이 틀렸다.
  config: 81,
  // 중계 폴더에 자격 소켓이 둘 이상이다.
  credential_ambiguous: 101,
  // 자격 소켓을 연 쪽의 uid가 제어 uid가 아니거나 확인하지 못했다.
  credential_peer: 102,
  // 자격 값을 받지 못했다(0바이트, 상한 초과, 쓸 수 없는 바이트).
  credential_refused: 103,
  // 자격을 받은 뒤 상한 안에 중계 소켓에 붙지 못했다.
  relay_missing: 104,
  // 중계 소켓을 연 쪽의 uid가 제어 uid가 아니거나 확인하지 못했다.
  relay_peer: 105,
  // 실행 폴더(home·work·tmp)를 만들지 못했거나 HOME에 Claude 첫 실행 상태 파일(config.ts CLAUDE_STATE_FILE)을 쓰지 못했다.
  prepare_failed: 106,
  // Claude를 띄우지 못했다.
  spawn_failed: 107,
  // Claude가 스스로 끝났다.
  main_exited: 108,
  // 자격 소켓에 붙는 중에 제어가 연결을 끊었다(ECONNRESET). 제어는 값을 넘긴 것으로 볼 수 있어 다시 찾지 않는다.
  credential_reset: 109,
  // Claude의 MCP 연결기가 사라졌거나 상한(config.ts CONNECTOR_WATCH) 안에 뜨지 않아 Claude를 끝냈다.
  connector_lost: 117,
} as const;

export type BodyExitCode = (typeof BODY_EXIT)[keyof typeof BODY_EXIT];
