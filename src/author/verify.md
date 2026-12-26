# 검증과 영수증 (`verify.ts`, `commands.ts`)

변경 묶음 하나를 정해진 명령 하나로 검증하고, 결과를 묶음의 digest에 묶은 영수증을 낸다. 밖으로 나갈 바이트(묶음과 로그)의 비밀 검사도 여기서 한다. **통과는 `state: "receipt"`이면서 `receipt.outcome`이 `passed`일 때뿐이다.** 다시 시도하는 길은 없다.

통과의 뜻은 "그 명령이 종료 코드 0으로 끝났다" 하나다. 시험을 지우거나 비운 변경도 통과한다. 그것은 리뷰가 본다.

## 차례

앞이 실패하면 뒤는 0번이다.

1. 명령 표에서 찾고, 자격 값이 견줄 만큼 긴지, 묶음의 digest와 기준 커밋이 원 요청과 같은지 본다.
2. 남은 프로세스가 없는지 센다.
3. `rebuildSource`로 새 폴더에 소스를 짓는다([collect.md](collect.md)).
4. 샌드박스에서 명령을 한 번 돌린다([sandbox.md](sandbox.md)).
5. `checkSource`로 소스가 그대로인지 다시 잰다.
6. 묶음을 검사하고, 로그를 검사한다.
7. 영수증을 적는다.

| `state` | 뜻 | 나가는 바이트 |
|---|---|---|
| `not_run` | 1~4에서 멈췄다. 명령은 시작되지 않았다 | 없다. **묶음도 검사하지 않았으니 내보내지 않는다** |
| `rejected` | 명령은 돌았지만 5~6에서 걸렸다 | 없다 |
| `receipt` | 끝까지 갔다. 통과가 아닐 수 있다 | 영수증(`bytes`), `bundle`, `log` |

내보내는 것은 돌려받은 `bundle`과 `log`다. 부를 때 넘긴 버퍼가 아니다. 3을 지났으면 결과와 상관없이 `folder`가 남는다. 부른 쪽이 지운다.

## 까닭

아래 말고는 `rebuildSource`, `checkSource`, 샌드박스의 까닭 그대로다. 취소는 어디서든 `cancelled`다. `path`에 비밀 꼴이나 자격이 들었으면 `null`로 바꾼다. `code`는 파일 시스템의 오류 코드나 걸린 비밀의 종류이고, 값은 어디에도 없다.

| 까닭 | 뜻 |
|---|---|
| `command_unknown` | 표에 없는 저장소나 명령 ID다 |
| `credential_uncheckable` | 자격이 하나도 없거나, 영숫자가 16자보다 적은 것이 있다 |
| `bundle_digest_mismatch`, `base_commit_mismatch` | 원 요청의 값과 다른 묶음이다 |
| `author_running` | 남은 프로세스가 있다 |
| `author_unknown` | 남은 프로세스가 없다고 확인하지 못했다 |
| `secret_in_title`, `secret_in_body`, `secret_in_path`, `secret_in_file` | 묶음의 그 자리에 비밀 꼴이 있다 |
| `credential_in_bundle` | 묶음에 이 역할의 자격이 있다 |
| `credential_in_log` | 로그에 자격이 있다. 샌드박스 안에는 자격이 없으므로 격리가 뚫린 것이다 |

## 영수증 `olive-verification-receipt/v1`

칸은 정확히 열셋이고 자유 글은 없다. 바이트는 묶음의 머리와 같은 정규 표기의 JSON이다([bundle.md](bundle.md)).

| 칸 | 값 |
|---|---|
| `format` | `olive-verification-receipt/v1` |
| `bundle_digest`, `repository`, `base_commit`, `result_tree` | 검증한 묶음의 SHA-256, 저장소의 숫자 ID, 기준 커밋, 결과 트리 |
| `command_id`, `commands_revision`, `tool_digest` | 명령의 ID, 명령 표와 샌드박스 인자의 digest, 도구의 SHA-256 |
| `outcome` | `passed`, `failed`, `timed_out`, `output_limit`, `exit_unknown`, `stop_unconfirmed` |
| `exit_code` | 0~255. `passed`는 0, `failed`는 0이 아닌 값, 그 밖은 `null` |
| `log_digest`, `log_bytes` | 로그의 SHA-256과 크기. **로그를 뺐으면 digest가 `null`이다** |
| `verified_at` | 부른 쪽의 시계가 준 시각(밀리초) |

읽을 때는 `readReceipt(bytes, bundle, head)`를 쓴다. 다른 묶음의 영수증은 `other_bundle`, 읽는 쪽의 표와 다른 표로 낸 것은 `commands_changed`다. **영수증은 서명이 아니다.** 누가 냈는지는 바이트를 나르는 길이 보장해야 한다.

## 남은 프로세스를 세는 법

`/proc`에서 자기와 자기 조상(PID 1까지)이 아닌 산 프로세스를 센다. 25ms를 두고 세 번 세어 모두 0일 때만 없다고 본다. **자기 자식도 센다:** 역할 프로그램이 PID 1이면 고아가 자기 자식이 된다. 그러니 다른 자식을 띄워 둔 채 부르지 않는다. 거두지 않은 좀비는 세지 않는다. 읽는 사이에 사라진 것, 읽지 못한 것, `hidepid`가 걸린 `/proc`, 다른 PID 공간의 `/proc`은 "모름"이다.

**알 수 없는 것:** 다른 PID 공간(다른 컨테이너)의 프로세스, 세 번 사이로 번호를 옮겨 다닌 프로세스, 프로세스가 끝나기 전에 바깥에 맡긴 일. 신호로 거두는 것은 대리의 일이다.

## 비밀 검사

- **꼴:** `src/secret-scan/`의 규칙으로 제목, 본문, 새 이름, 바뀐 파일의 내용, 로그를 본다. 가려서 내보내지 않는다.
- **자격:** 부른 쪽이 넘긴 값의 16자 조각이 그대로, base64로, URL 부호화로 들었는지 본다. 영숫자만 견주므로 줄을 나눠도 걸린다. 묶음은 이어 붙여 본다.
- **기준에 글자까지 같은 줄은 봐준다.** 시험의 가짜 비밀번호나 잠금 파일의 해시가 든 파일도 고칠 수 있어야 한다. 그 줄은 이미 그 저장소에 있다. 줄이 한 글자라도 다르면 봐주지 않는다.
- **로그에는 그 예외가 없다.** 실패한 시험이 가짜 비밀번호가 든 줄을 찍으면 로그가 빠진다. UTF-8이 아니거나 NUL이 든 로그도 뺀다.

**못 잡는 것:** 두 번 부호화하거나 16진, 압축, 뒤집기로 바꾼 자격과, 꼴도 이름도 없는 비밀. 새 의존성의 잠금 파일 해시는 무작위 값으로 보여 거절된다(`opaque`).

## 명령을 더하거나 바꿀 때

`commands.ts`의 표만 고친다. 도구는 작성 이미지의 그 경로에 같은 바이트로 있고 역할이 쓸 수 없어야 한다. 판(`commands_revision`)은 표와 샌드박스 인자에서 셈하므로 따로 올리지 않는다. 바뀌면 앞서 낸 영수증은 모두 `commands_changed`가 된다.
