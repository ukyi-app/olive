# 보관한 묶음 보내기 (`bundle-send.ts`)

작성 역할이 낸 변경 묶음을 보관소에서 읽어 자체 리뷰 실행기로 보낸다. 받는 쪽은 `src/executor/bundle-inbox.md`다. 조립은 자체 리뷰를 맡기는 감독에서만 이 모듈을 만든다(`src/supervisor/runtime/review-assign.md`). 기본은 꺼짐이다.

## 차례

1. **`claim`**: 시작을 장부에 적기 전에 부른다. 묶음을 읽어 지문과 길이를 확인하고 `{ digest, length }`를 낸다. 바이트는 쥐지 않는다. `ready`가 아니면 시작을 적지 않는다.
2. 그 값을 `startDraft`의 `bundle`에 넘긴다. 지문은 실행 줄의 `snapshotDigest`와 같아야 한다.
3. **`onReceipt`**: 장부가 받은 접수 영수증마다 부른다. 실행 줄의 역할이 `pr_review`가 아니거나 공개 PR 리뷰의 실행(`isPullRun`)이면 아무 일도 없다. 묶음을 다시 읽어 그 연결로 조각을 하나씩 보낸다.

조각마다 쓰기 바로 앞에서 자격 값과 같은 확인(`credential-send.ts`의 `checkTarget`)을 한다. **앞 조각이 `flushed`로 끝난 뒤에 다음 조각을 싣는다:** 1MiB를 한 번에 실으면 서버의 대기량 상한에 걸려 그 연결이 닫힌다.

## 결과

| 관측 | 뜻 | 다음 |
|---|---|---|
| `written` | 조각을 모두 넘겼다. 상대가 받았다는 뜻이 아니다 | 다시 보내지 않는다 |
| `unread` | 묶음을 읽지 못했다(`missing`·`unknown`·`mismatch`) | 다음 접수 영수증에 다시 읽는다 |
| `not_written` | 넘긴 바이트가 0이다 | 다음 접수 영수증에 다시 보낸다 |
| `cut` | 일부만 넘겼거나 모른다 | 다시 보내지 않는다. 실행기가 실패로 끝낸다 |

## 조립이 잇는 자리

- **`read`**: 리뷰 실행 ID와 지문을 받아 보관소의 `read(작성 실행 ID, 지문)`(`scheduler/artifact-store.ts`)을 부른다. 어느 작성 실행의 묶음인지는 이 모듈이 모르고, `review-assign.ts`의 `reviewBundleReader`가 부탁의 키에서 읽는다.
- **시작 박자**: `startRun` 앞에서 `claim`, `startDraft`에 `bundle`. 실행을 배정할 때 `snapshotDigest`를 묶음의 지문으로 적는다.
- **재전송 박자**: 장부가 길이를 적지 않아 다시 낼 때마다 `claim`을 부른다. 확인하지 못하면 그 시작을 다시 내지 않는다(`withheld`, `bundle_unusable`). 공개 PR 리뷰의 시작에는 `claim`을 부르지 않고 `subject`를 싣는다.
- **접수 영수증**: 질문 보내기 뒤에 `onReceipt`를 부른다. 돌려준 약속은 거절되지 않아 기다리지 않아도 된다.

## 한계

- 보낸 실행의 기억은 메모리에만 있다. 보내는 도중 감독이 다시 뜨면 연결도 끊겨 그 실행은 실패로 끝난다.
- 묶음은 비밀 검사를 하지 않은 채 보관된다. 이 모듈도 검사하지 않는다. 받는 역할이 리뷰어를 부르기 전에 검사한다(`src/reviewer/role.md`).
