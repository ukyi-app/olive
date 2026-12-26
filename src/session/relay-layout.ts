// 제어 컨테이너와 본체 컨테이너가 함께 쓰는 중계 폴더의 꼴. 제어 쪽(body-port.ts)이 만들고 본체 init(src/body/)이 찾는다.
// 두 쪽은 다른 컨테이너의 다른 실행 파일이라 이 값을 사본 없이 이 한 파일에서 가져온다.
//
// <중계 폴더>/<실행 이름>/credential.sock: 자격 소켓(제어가 듣고, 본체 init이 붙어 값을 한 번 받는다).
// <중계 폴더>/<실행 이름>/relay.sock: 중계 소켓(제어 쪽 중계 터미널이 듣고, 본체 init이 붙어 PTY의 바이트를 잇는다).

// 실행 이름: 실행마다 새로 뽑는 16바이트 난수의 소문자 16진수 32자.
export const RUN_NAME = /^[0-9a-f]{32}$/;
export const CREDENTIAL_SOCKET = "credential.sock";
export const RELAY_SOCKET = "relay.sock";
// <중계 폴더>/<실행 이름>/tool.sock: 도구 소켓(제어가 시작된 실행 동안 듣고, 본체의 MCP 연결기가 도구 호출과 턴 끝 보고마다 붙는다).
export const TOOL_SOCKET = "tool.sock";
// <중계 폴더>/<실행 이름>/relay.end: 중계 프로그램(relay-serve.ts)이 끝날 때 남기는 끝의 이름 한 줄(JSON {"end": <RelayEnd의 kind>}).
// 제어 쪽 깨짐 감시(watch.ts)가 읽는다. 값·화면은 싣지 않는다.
export const RELAY_END = "relay.end";

// 본체 컨테이너에 중계 폴더가 붙는 고정 경로. 본체의 MCP 연결기는 Claude가 인자·환경 없이 띄우므로(config/claude/managed-mcp.json)
// 이 값으로 중계 폴더를 찾는다. 본체 init의 중계 폴더 인자도 이 값이어야 한다(이미지·차트가 넘긴다).
export const BODY_RELAY_DIR = "/run/olive/relay";

// 중계의 한 쪽이 상대에게 아직 쓰지 못한 바이트의 상한. 넘으면 상대가 읽지 않는 것으로 보고 중계를 닫는다(두 쪽 같은 값).
export const RELAY_PENDING_MAX = 8 * 1024 * 1024;
