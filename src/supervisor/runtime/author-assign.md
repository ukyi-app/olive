# 작성 배정(`author-assign.ts`)

관리자가 "이 저장소를 고쳐 줘"라고 하면 감독이 작성 작업자에게 일 하나를 맡기고, 검증을 통과한 변경 묶음을 보관한다. **PR은 만들지 않는다.**

## 언제 켜지나

작업자 도구가 이어진 감독(`worker-tool-wiring.md`)에서 둘이 모두 있을 때만이다: 작성 설정(`SupervisorSettings.author`, 환경 `OLIVE_AUTHOR_*` 둘)과 등록표의 활성 작성 실행기. 하나라도 없으면 진단만 있는 감독과 같다. 설정이 있으면 기동 기록 `author_tools`에 실행기가 몇인지 남는다.

숫자의 꼴과 관계는 이 파일의 `authorFromEnv`가 본다. 진단, 작성의 기대 revision, 작성의 대상이 없는 채 작성만 켠 것은 진입점이 91로 막는다(README "작성 배정"): 받아 두고 끝내 배정하지 못하는 부탁이 된다.

본체 쪽 스위치는 따로다(본체 init의 다섯째 인자 `author`). 본체만 켜면 맡길 수 있다고 말하고 늘 거절당하고, 감독만 켜면 본체가 맡기지 않는다.

## 접수

`start_worker`에 `role: code_author`, `target`(닫힌 이름), `purpose: change`, `brief`(관리자의 부탁)를 받는다. 저장소와 번호는 `src/author/request.ts`의 `TARGETS`에서, 커밋과 트리는 현관의 답에서 온다.

| 확인 | 어긋나면 |
|---|---|
| 지금 처리 중인 입력인가 | `not_own_input` |
| `target`이 목록에 있는가 | `target_not_allowed` |
| 관리자가 말로 시킨 입력인가(접수 출처 `admin`) | 경보면 `origin_not_allowed`, 모르는 출처면 모름 |
| 고정 계정이 구독인가 | `account_not_allowed` |
| 저장소의 지금 커밋과 트리를 읽었는가 | 읽지 못했으면 `base_unavailable`, 답을 모르면 모름. 둘 다 적지 않는다 |
| 부탁의 글 전체가 16,384바이트 안인가 | `malformed_argument`(`task.brief`) |

**입력 하나에 작성 작업은 하나다.** 재시도 키가 입력과 목적으로 정해지고 목적이 하나뿐이다. 같은 부탁을 다시 부르면 처음에 고정한 기준 그대로 같은 작업을 돌려준다: 기준을 새로 읽으면 그사이 커밋이 늘었을 때 `retry_conflict`가 된다.

**동시에 하나만 돈다.** 작업자 자리가 전체에 하나이기 때문이다(`scheduler/queue.ts`). 다른 작업자가 쓰고 있으면 받아 두고 답에 `waiting: "another_worker"`를 싣는다.

부탁의 글(`src/author/author.md` "부탁")은 진단의 질문과 같은 보관소와 길로만 간다. 장부에는 참조와 digest만 있다.

## 자격

작성 실행기에는 진짜 구독 토큰 대신 고정 가짜 값이 간다(`src/supervisor/dispatch/role-credential.ts`). 모델이 쓰는 도구가 그 컨테이너에서 돌고, 진짜 토큰은 모델 중계만 쥔다. 고정 계정의 접수 확인(위 표)은 그대로지만 **감독의 계정 파일이 읽히는지는 보지 않는다**: 작성의 모델 호출은 중계의 토큰으로 나간다.

## 배정 전 사실

저장한 글을 다시 읽어 부탁의 꼴이 맞을 때만 채운다. 모르는 칸은 비우고, 하나라도 비면 배정하지 않는다.

| 사실 | 거짓(배정해도 됨)인 때 |
|---|---|
| `prior_run_end_unconfirmed` | 앞 작업자 실행의 끝을 확인했다(진단과 같은 판정) |
| `role_purpose_not_allowed` | 장부의 역할과 목적이 작성의 것이다 |
| `source_not_pinned` | 커밋과 트리가 든 글의 digest가 장부의 줄과 같다 |
| `self_repo_write` | 막는 저장소 넷(`SELF_REPOSITORIES`)이 아니다 |
| `external_code` | 고칠 수 있는 목록의 저장소다. 목록에 바깥 사람이 쓰는 저장소를 더하면 이 근거가 거짓이 된다 |
| `self_fix_basis_closed` | 관리자의 입력에서 왔다 |

## 결과

`worker_result`는 역할의 요약과 항목 대신 상태 하나를 준다(`scheduler/author-result.ts`의 `AuthorChange`).

**통과(`changed`)는 셋이 서로 맞을 때뿐이다:** 결과의 참조로 읽은 보관 묶음, 결과에 실린 영수증(`readReceipt`), 장부에 고정한 부탁의 저장소와 기준. 통과했다는 결과에 묶음이 없으면 `bundle_lost`, 묶음은 있는데 근거가 어긋나면 `unverified`다. 보관소를 읽지 못한 것은 모름이다.

모델이 쓴 글(`words`, `details`)은 진단 결과와 같은 비밀 검사(`result-release.ts`)를 지난 뒤에만 나간다.

**역할이 낸 파일 이름(`path:`)은 주지 않고, `words`는 그대로 준다.** 받는 사람이 부탁한 관리자이고, 작업자의 물음과 선택지를 그대로 전해야 쓸모가 있다. 그래서 작업자가 그 글에 파일 이름이나 부탁의 글을 적으면 관리자에게 그대로 간다.

**함정:** 묶음 자체는 비밀 검사를 하지 않은 채 보관된다. 묶음을 밖으로 내는 쪽이 검사한다(`scheduler/artifact-store.md`).

## 남는 한계

- **작성이 도는 동안(최대 배정 기한) 진단은 기다린다.** 자리가 하나이고, 본체도 결과를 묻느라 다른 말을 받지 못한다.
- **진단과 작성의 프로필 revision 글자가 같아야 한다**(`diagnosis-assign.md` "남는 한계").
- **감독과 작성 이미지의 명령 표(`src/author/commands.ts`)가 다르면 통과한 변경도 `unverified`(`commands_changed`)다.** 두 이미지를 같은 커밋에서 올린다.
- **본체가 호출을 거두거나 60초(`src/session/tools.ts`의 `TOOL_WAIT_MS`)를 넘겨 `timeout`을 받아도 부탁은 적힐 수 있다.** 세션 실행기는 거둔 호출을 감독에 알리지 않는다. 같은 부탁을 다시 부르면 같은 작업을 돌려준다.
- **옛 부탁을 이번 말의 부탁으로 잘못 옮기는 본체의 실수는 막지 못한다.** 감독은 입력의 ID와 출처만 본다.
