# 자체 리뷰 배정

작성 작업이 낸 변경을 다른 회사의 모델이 한 번 보게 맡기고 결과를 읽는다. 코드는 `review-assign.ts`(설정, 접수의 판단, 배정 전 사실, 관계 읽기)와 `src/supervisor/scheduler/tools.ts`의 `reviewBrief`(접수), `src/supervisor/scheduler/review-result.ts`(결과)다.

**기본은 꺼짐이고, 켜도 지금은 배정되지 않는다.** `src/supervisor/roles/policy.ts`의 `pr_review` 방식 목록이 비어 있어 접수가 `account_not_allowed`로 끝난다. 리뷰어의 자격을 정할 때 그 목록을 채운다.

## 흐름

```
start_worker {role: "pr_review", ref: 작성 작업의 ref}
  → 접수: 작성 작업의 끝과 묶음 확인, 부탁의 글을 지어 저장
  → 대기: 앞 작업자가 정리까지 마쳐 자리를 놓을 때까지
  → 배정: 실행 줄의 snapshot digest = 묶음의 지문
  → 시작: 묶음의 지문과 길이를 지시에 서명해 싣는다
  → 접수 영수증: 질문, 묶음 조각, 자격 값
  → 결과: worker_result의 review
```

## 부탁

인자는 `role`과 `ref` 둘뿐이다. 저장소, 기준 커밋, 지문은 감독이 장부에 고정한 작성 부탁과 보관한 묶음에서 읽는다. 리뷰어에게 주는 사람의 말은 작성을 맡길 때의 글이고, 4,000자를 넘으면 앞에서부터 그만큼만 준다(`src/reviewer/request.ts`). 비밀 검사는 자르기 전의 글 전체에 한다: 자르면 비밀을 알아볼 단서만 떨어져 나가고 값이 남을 수 있다.

| 거절 | 뜻 |
|---|---|
| `unknown_field`, `malformed_argument` | 인자의 꼴. 리뷰를 켜지 않은 감독에서는 `ref`가 모르는 칸이다 |
| `not_found` | 이 입력이 맡긴 작업이 아니다 |
| `result_not_ready` | 작성이 정리까지 끝나지 않았다 |
| `change_not_passed` | 검증을 통과한 변경이 없다. 작성 작업이 아닌 것, 변경 없음, 실패, 영수증이나 기준이 묶음과 어긋난 것을 가르지 않는다 |
| `bundle_lost` | 통과했는데 묶음이 보관소에 없다 |
| `input_closed` | 맡긴 입력이 만료됐거나 취소됐거나 잊혔다 |
| `input_not_fixed` | 작성을 맡길 때 저장한 글을 읽을 수 없다 |
| `origin_not_allowed` | 관리자의 말이 아니다 |
| `account_not_allowed` | 역할 표가 방식을 비워 두었거나 계정이 하나가 아니다 |
| `secret_in_request` | 작성을 맡길 때의 글에 비밀로 보이는 것이 있다. 리뷰어에게 넘기지 않고 저장하지도 않는다 |
| `review_attempts_exhausted` | 시작하지 않고 닫힌 리뷰가 `REVIEW_ATTEMPTS_MAX`번이다. `ref`는 마지막 리뷰의 것이다 |

읽지 못한 것은 모두 `unknown`이고 아무것도 적지 않는다.

**작성 하나에 도는 리뷰는 하나다.** 같은 `ref`로 다시 부르면 이미 있는 리뷰를 돌려준다. 시작하지 않은 것이 확실한 리뷰(`not_started`: 배정 전에 거둠, 대기에서 닫음, 실행기가 받은 적 없음)만 새 리뷰가 된다. 한도에 걸린 리뷰와 도중에 실패한 리뷰는 다시 부탁할 수 없다: 다시 부르면 한도에 걸린 계정을 또 부르고, 원하는 판정이 나올 때까지 되풀이할 수 있다.

**시작했는지 모르는 리뷰도 다시 맡기지 않는다.** 시작 영수증도 결과도 없이 `finalized`인 실행은 뜨지 못한 것과, 뜬 뒤 영수증을 적기 전에 파드가 바뀐 것이 같은 줄이다. 그래서 실행기가 받은 뒤 묶음이나 자격을 받지 못해 뜨지 못한 리뷰도 다시 부탁할 수 없다. 그 리뷰의 `worker_result`는 `result_check_failed`다.

**리뷰는 본체가 부탁한다.** 감독이 작성의 통과를 보고 스스로 배정하면 부탁 하나로 끝나지만, 맡긴 말이 취소됐거나 관리자가 PR을 원하지 않은 때에도 리뷰어의 한도를 쓴다.

## 관계

리뷰가 본 작성 실행의 ID는 부탁 줄의 키에 있다: `start_worker:<입력>:review:<작성 실행 ID>:<번호>`. 장부는 부탁 줄의 키를 바꾸거나 지우지 못하게 막는다. 목적의 꼴에는 콜론이 없어 다른 부탁의 키와 겹치지 않는다. 읽는 곳은 `reviewedRunOf` 하나다. **함정:** 키의 꼴을 바꾸면 이미 적힌 리뷰의 짝을 찾지 못한다.

장부의 판은 그대로다. 앞 이미지도 이 장부를 연다. 다만 배정됐지만 시작하지 않은 리뷰 줄(`queued`)이 남은 채 앞 이미지로 되돌리면, 그 감독은 묶음 없이 시작을 적고 지시를 만들지 못해 작업자 자리가 묶인다. 되돌리는 차례는 아래 "끄기"다.

## 자리와 기한

작성과 같은 규칙이다(`author-assign.md`): 작업자 자리는 하나이고, 앞 실행이 정리 영수증을 낼 때까지 뒤의 부탁을 배정하지 않는다. 기한은 배정 때부터 흐른다.

**진단이 기다리는 가장 긴 시간**은 리뷰 하나에 `OLIVE_REVIEW_ASSIGN_DEADLINE_MS`와 정리 시간이다. 작성에 바로 이어지면 작성의 기한이 더해지고, 시작한 리뷰는 다시 맡기지 않으므로 작성 하나에 리뷰의 기한은 한 번만 더해진다. 실행기가 사라져 끝을 확인하지 못하면 상한이 없다: 관리자가 자리를 풀어야 한다.

묶음을 보관소에서 지금 읽지 못하면 시작하지 않고 다음 박자에 다시 읽는다(`bundle_unread`). 기한이 지나면 시작 후보에서 빠진다. 없거나 지문이 다르면 그 대기 실행을 닫는다(`bundle_unusable`).

배정한 뒤 시작하기 전에 지정 실행기가 끊겼으면 시작을 적지 않고 닫는다(`executor_absent`, 까닭은 `dispatch/assign-loop.md` "맡기지 않을 실행기"). 그 부탁은 `REVIEW_ATTEMPTS_MAX`의 하나를 쓴다. 감독이 다시 뜬 직후 실행기가 붙기 전의 대기 리뷰도 같다. 다른 프로필로 다시 붙었거나(`profile_mismatch`) 기한까지 송신 여유가 모자라도(`deadline_too_close`) 같다.

## 결과

`worker_result`는 `review` 하나를 준다. 묶음의 바이트, 파일의 내용과 이름, 리뷰 모델이 쓴 글은 주지 않는다.

| `state` | 뜻 |
|---|---|
| `reviewed` | 영수증이 보관한 묶음의 것이다. `verdict`(`pass`, `changes_requested`, `cannot_review`), 지적의 수 `findings`, 심각도마다의 수 `severities`(`P0`, `P1`, `P2`, `P3`) |
| `failed` | 리뷰하지 못했다. `stage`와 `reason`은 역할이 낸 이름이다(`src/reviewer/role.md`). 한도는 `usage_limit`, `rate_limit`, `not_in_plan`이다. 받지 않는 요금제는 이름을 빼고 `plan_unsupported`로만 준다 |
| `bundle_lost` | 견줄 묶음이 보관소에 없다 |
| `unverified` | 영수증이 없거나 이 묶음의 것이 아니거나, 심각도마다의 수가 없거나 영수증의 수와 다르거나(`counts_mismatch`), 실행의 끝이 판정과 다르다. 판정이 `pass`나 `changes_requested`면 `completed`, `cannot_review`면 `failed`로 끝나야 한다 |
| `withheld` | 비밀로 보이는 글이 있어 결과 전체를 막았다 |

**통과는 `verdict`가 `pass`인 것 하나뿐이다.** 지적이 0개여도 다른 판정이면 통과가 아니다.

**지적의 제목은 주지 않는다.** 믿지 못할 코드를 읽은 모델이 쓴 글이라 파일 이름이나 지시가 옮겨 올 수 있고, 걸러도 다른 표기로 남는다. 본체는 무엇이 문제인지 모르고 심각도마다의 수만 안다.

**감독에서 제목이 남는 곳은 결과 보관소뿐이다**(`OLIVE_RESULT_DIR`의 그 리뷰 실행의 기록, 맡긴 입력이 끝나면 지운다). 꺼내 보는 관리 명령은 없다(`src/supervisor/admin/protocol.ts`의 `ADMIN_COMMANDS`). 설명과 고치는 법은 역할이 결과에 싣지 않아 보관되지 않는다.

게시 도구가 쓸 짝은 `publicationWork`가 준다: 같은 입력, 두 역할, 둘 다 `finalized`, 키의 작성 실행 ID, 리뷰 실행의 snapshot digest가 모두 맞을 때만 리뷰를 싣는다. 조립은 자체 리뷰가 켜졌을 때 게시 도구에 이것을 준다(`publication-tool-wiring.ts`).

## 켜기

1. 리뷰어의 자격을 정한다: `roles/policy.ts`의 `pr_review` 방식과 `credential`, 그 방식의 참조와 보낼 값(`src/supervisor/dispatch/role-credential.ts`), 계정 고르기(`src/supervisor/accounts/fixed.ts`는 모든 역할에 계정 하나를 고른다).
2. 감독, 실행기의 제어, 대리를 설치하는 init을 같은 판으로 올린다(`src/executor/bundle-inbox.md` "섞인 판").
3. 등록표에 대상 `reviewer`의 활성 `pr_review` 실행기를, `OLIVE_PROFILE_REVISIONS`에 `pr_review` 칸(진단, 작성과 같은 값)을, `OLIVE_TARGETS`에 대상을 넣는다.
4. `OLIVE_REVIEW_ASSIGN_DEADLINE_MS`(20분 초과)와 `OLIVE_REVIEW_RUN_TOKENS`를 넣고 기록 `review_tools`의 `linked`가 `true`인지 본다.
5. 본체 init의 다섯째 인자를 `publish`로 바꾼다. 리뷰의 부탁(`start_worker`의 `ref` 칸)과 지시는 게시 도구와 함께 이 인자 뒤에 있다: 리뷰만 켠 본체는 없다. 먼저 볼 것은 `src/supervisor/frontdoor/publication-tool.md` "켜기"에 있다.

## 끄기

**이 차례대로만 한다.** 배정됐지만 시작하지 않은 리뷰가 남은 채 감독 이미지를 되돌리면, 앞 이미지가 시작을 적고 지시를 만들지 못해 작업자 자리가 묶이고 진단이 멈춘다.

1. **본체 init의 다섯째 인자를 `author`로 돌린다.** 연결기(`src/body/mcp.ts`)가 자체 리뷰의 부탁을 감독에 넘기지 않고 모르는 도구로 거절한다. **함정:** 그 거절이 없는 앞 판의 연결기가 섞여 있으면 부탁이 감독까지 온다. 그때는 2에서 감독의 리뷰 설정을 뺀 뒤부터 접수가 닫힌다.
2. **감독의 `OLIVE_REVIEW_*` 둘을 빼고 다시 띄운다. 이미지는 그대로 둔다.** 이 감독은 복원을 마친 뒤 배정 박자마다 정지 세대와 실행 목록을 읽고, 박자가 유효할 때 대기 리뷰의 닫기를 시도한다(`review_off`). 접수가 닫혀 있어도 시도한다. 읽지 못했거나 닫기를 적지 못한 박자에는 남으므로 3에서 확인한다.
3. **대기 리뷰가 없는지 본다.** 관리 명령 `status`가 `restore_not_done`이 아니라 상태 한 줄을 내고 `queued`가 `0`이면 된다. `0`은 배정 전 부탁과 대기 실행이 모두 없다는 뜻이다.
   - **`queued`가 양수면 0이 될 때까지 되돌리지 않는다.** 이 이미지를 그대로 두면 리뷰는 꺼진 채이고 다음 박자가 다시 닫는다. 만료된 배정 전 부탁도 세므로 0이 되지 않을 수 있다.
   - **예외는 하나다.** 끄기 전의 대기 리뷰를 모두 알고, 이 감독이 뜬 뒤의 기록 `assign_held`에서 그 실행마다 `reason`이 `review_off`인 마지막 줄이 `closed: true`일 때만 양수여도 나아간다. 대기 리뷰의 목록을 주는 관리 명령은 없으므로, 하나라도 모르면 0을 기다린다. 남은 배정 전 부탁은 자리를 묶지 않는다: 앞 이미지에는 리뷰의 실행 계획이 없어 배정하지 않는다.
   - **`assign_held`가 없는 것을 닫을 리뷰가 없었다는 뜻으로 읽지 않는다.** 닫기를 건너뛴 박자도 그 줄을 남기지 않는다. 기록 `beat`의 `assign`으로도 가를 수 없다: 배정 함수가 돌아왔으면 `returned`이고, 배정과 닫기를 건너뛴 박자도 같다(`ran`은 바깥 칸 `kind`의 값이다).
4. **도는 리뷰가 없는지 본다.** 관리 명령 `holds`의 `truncated`가 `false`이고, `runs`와 `slotHolds` 둘 다에 `executorId`가 `executor/pr_review/`로 시작하는 줄이 없어야 한다. `holds`에는 대기 리뷰가 보이지 않으므로 3을 대신하지 못한다.
   - **`slotHolds`를 빼고 보면 놓친다.** 장부에 없는 리뷰가 돌고 있던 것을 복원이 찾으면 `queued`가 `0`이고 `runs`가 비어도 점유가 `slotHolds`에만 남고, 이미 진단을 막고 있다. 푸는 법은 README의 "자리 풀기"(`release-hold`)다.
5. **등록표의 리뷰 줄과 리뷰 실행기를 내린다.** 도는 리뷰가 남은 채 내리면 끝을 확인하지 못해 관리자가 자리를 풀어야 한다.
6. **감독 이미지를 되돌린다.**
