// 본체 init 시험의 preload: Bun.connect를 부른 직후 이 프로세스의 이벤트 루프를 50ms 막는다.
// 부하가 걸린 노드에서 본체 init이 connect 뒤 늦게 도는 경우다. 그 사이 상대가 받고 쓰고 닫으면 Bun은 연결 완료를 처리하기 전이라
// 받은 바이트를 버리고 ECONNRESET을 낸다. 이 경합을 매번 걸기 위해 시험이 진입점 앞에 --preload로 붙인다.
const connect = Bun.connect;
Bun.connect = ((options: Parameters<typeof connect>[0]) => {
  const connecting = connect(options);
  Bun.sleepSync(50);
  return connecting;
}) as typeof Bun.connect;
