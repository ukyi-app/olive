// 수신점 검사 시험의 도우미: 시험이 bwrap(--unshare-net)으로 새 네트워크 namespace 안에 띄운다. 인자 <모드> [<경로>].
// 모드 none은 아무것도 열지 않고, tcp는 127.0.0.1의 TCP를, udp는 묶인 UDP를, unix는 <경로>의 경로 유닉스 소켓을, abstract는 abstract 이름의
// 유닉스 소켓을 듣는다. 연 뒤 "ready <pid>" 한 줄을 찍고 stdin이 닫힐 때까지 산다. pid namespace는 나누지 않아 시험이 /proc/<pid>/net을 읽는다.
// 끝내기는 신호가 아니라 stdin의 EOF다: 시험이 bwrap에 신호를 보내도 bwrap만 끝나고 안의 도우미는 남는다(bwrap 0.11.1, --die-with-parent로도 남음).
export {};
const [mode, path] = process.argv.slice(2);
if (mode === "tcp") Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
else if (mode === "udp") await Bun.udpSocket({ hostname: "127.0.0.1", port: 0 });
else if (mode === "unix") Bun.listen({ unix: path!, socket: { data: () => {} } });
else if (mode === "abstract") Bun.listen({ unix: `\0olive-test-${process.pid}`, socket: { data: () => {} } });
else if (mode !== "none") process.exit(2);
console.log(`ready ${process.pid}`);
for await (const _ of Bun.stdin.stream());
process.exit(0);
