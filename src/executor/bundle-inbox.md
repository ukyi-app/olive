# 변경 묶음 우편함 (`bundle-inbox.ts`)

자체 리뷰 역할(`pr_review`)이 볼 변경 묶음을 감독에게서 받아 역할 컨테이너의 파일(`bundle-file.ts`의 `INPUT_FILE`)로 넘기는 길이다. **온전한 묶음이 파일로 놓인 뒤에만 역할 프로그램이 뜬다.** 역할 프로필의 `inputFile`이 `"bundle"`인 실행기에서만 쓴다. 그 칸이 없으면 소켓은 조각을 모르는 틀로 보고 연결을 닫는다(`frame_unknown_kind`).

보내는 쪽은 `src/supervisor/dispatch/bundle-send.md`, 파일을 쓰는 쪽은 `src/agent/agent.md` "입력 묶음"이다.

## 차례

1. 서명된 `task_start`의 `bundle`(지문과 길이)을 작업자가 `expect`로 적는다. 접수 영수증보다 먼저다. 프로필의 `inputFile`과 지시의 `bundle` 가운데 하나만 있으면 접수하지 않는다.
2. 소켓은 맞춘 지금 연결에서 받은 조각을 줄에 넣지 않고 바로 `offer`로 넘긴다. 맞추기 전에 온 조각이면 연결을 닫는다(`value_not_synced`).
3. 작업자는 질문을 받은 뒤, 자격 값보다 먼저 `take`로 기다린다. 상한은 `worker.ts`의 `BUNDLE_WAIT_MS`다.
4. 띄우기 바로 앞에서 `refusal`을 다시 본다.
5. launcher의 `inputFile` 훅으로 원격 대리에 넘긴다. 같은 컨테이너에서 띄우는 `bunLauncher`는 파일을 쓰지 않으므로 이 훅을 받으면 띄우지 않는다.

## 띄우지 않는 까닭

| 이름 | 뜻 |
|---|---|
| `bundle_wrong_run` | 다른 실행 ID의 조각이 왔다 |
| `bundle_mismatch` | 조각의 지문이나 전체 길이가 지시와 다르다, 위치가 이어지지 않는다, 다 온 바이트의 SHA-256이 지시의 지문과 다르다 |
| `bundle_duplicate` | 다 받은 뒤 조각이 더 왔다 |
| `bundle_connection_closed` | 묶음을 기다리던 연결이 끝났다 |
| `bundle_missing` | 상한 안에 다 오지 않았다(작업자가 붙이는 이름) |

거절은 풀리지 않는다. 뒤에 맞는 묶음이 처음부터 와도 그 실행은 뜨지 않는다. 실행은 `failed`로 끝나 종료 영수증이 나가고 자리가 풀린다. 이름은 실행기의 기록 줄(`묶음 없이 띄우지 않는다 run=… reason=…`)에만 있다.

## 메모리

우편함이 쥐는 바이트는 한 실행의 묶음 하나(`ARTIFACT_MAX_BYTES`)까지다. 맞는 첫 조각이 왔을 때 지시가 말한 길이로 한 번 잡는다. 대리의 디코더도 묶음 하나까지 쥐고, 링크 소켓이 받지 못한 나머지가 묶음 하나의 틀만큼 더 있을 수 있다. 버리는 바이트는 0으로 채운다.

## 섞인 판

묶음을 모르는 쪽이 하나라도 있으면 리뷰어는 뜨지 않는다. 진단과 작성의 시작 지시, 링크의 `start`, 틀의 바이트는 그대로다.

| 감독 | 실행기의 제어 | 대리 | 리뷰 시작의 끝 |
|---|---|---|---|
| 묶음을 보냄 | 모르는 앞 판 | 어느 판이든 | 제어가 지시를 `unknown_field`로 거절한다. 접수 영수증이 없어 감독은 조각을 보내지 않는다 |
| 모르는 앞 판 | 받음 | 어느 판이든 | 제어가 `bundle` 없는 지시를 `body_malformed`로 거절한다 |
| 묶음을 보냄 | 받음, 프로필에 `inputFile` 없음 | 어느 판이든 | 제어가 접수하지 않는다 |
| 묶음을 보냄 | 받음 | 모르는 앞 판 | 대리가 `start`를 거절하고 끝난다. 제어는 `link_lost_mid_run`으로 잠기고 그 실행은 `unknown_running`이다 |

앞 판의 제어는 프로필의 `inputFile` 칸도 몰라 82로 뜨지 않는다.

## 한계

- **이어받기가 없다.** 받는 도중 연결이 끊기면 그 실행은 실패다.
- 묶음의 안은 해석하지 않는다. 꼴과 기준 커밋의 대조는 역할 프로그램이 한다(`src/reviewer/role.md`).

## 시험

`test/executor/worker-bundle.test.ts`(실제 유닉스 소켓과 대리, 거절마다의 끝, 취소, 앞 판의 대리), `test/executor/socket.test.ts`의 "묶음", `test/e2e/review-bundle.test.ts`(가짜 감독의 상호 TLS부터 리뷰 영수증까지).
