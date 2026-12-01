-- 판 11: 현관(olive-control/v2) 작업 기록. 계약은 작업을 (보낸 쪽, job_id) 하나로 보고 결과를 job_status 하나로 답한다(v2.md "작업 ID와 조회").
-- 받은 효과 표는 현관이 낸 효과를 어떤 동작·request_digest로 받았고 확정 결과가 무엇인지, 보낸 효과 표는 감독이 낸 효과의 원 요청
-- digest(그 봉투의 body_digest)다. 보낸 쪽 digest는 본문에 세대가 들어 있어 나중에 다시 계산할 수 없으므로 보낼 때 적어 둔다.
-- 이 판은 표와 쓰기·읽기만 둔다. 효과를 처리해 결과를 정하는 것은 처리기의 일이다.
-- 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않는다. 올라간 장부의 새 표는 비어 있고 기존 줄은 바뀌지 않는다.
-- 줄은 지우지 않는다(트리거). 지울 수 있으면 같은 job_id의 다른 본문이 새 작업으로 들어가 "같은 ID 다른 digest"의 충돌이 사라진다.
-- 보관 기한은 정하지 않았다: 지우는 길이 필요하면 그 규칙과 함께 다음 판이 이 트리거를 바꾼다.
-- 결과는 글 칸 없이 동작마다 닫힌 목록의 outcome 하나와 풀기 준비의 실행 세대 하나로만 둔다(원문이 장부에 들어올 자리가 없게).

-- 현관이 낸 효과마다 한 줄. sender는 계약의 당사자 이름이고 v2의 현관은 하나다.
-- - action: 현관만 내는 효과 동작 열. request_digest: 받은 봉투의 body_digest(소문자 16진 64자).
-- - state: pending(받았고 결과를 아직 적지 않음) 또는 confirmed(결과를 적음, 이후 바뀌지 않음).
-- - outcome: confirmed의 결과 이름. 동작마다 계약의 확정 결과 꼴(stop.ts·inputs.ts·events.ts)과 같은 목록이다.
-- - execution_generation: release_prepare의 prepared에만 있다(계약상 2 이상).
CREATE TABLE frontdoor_received_jobs (
  sender TEXT NOT NULL CHECK (sender IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  action TEXT NOT NULL CHECK (action IN ('stop_prepare', 'stop_commit', 'release_prepare', 'release_commit', 'input_submit', 'input_cancel', 'approval_changed', 'publication_changed', 'merge_observed', 'source_forgotten')),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed')),
  outcome TEXT CHECK (outcome IS NULL OR action || ':' || outcome IN (
    'stop_prepare:prepared',
    'stop_commit:stopped',
    'release_prepare:prepared',
    'release_prepare:refused',
    'release_commit:released',
    'release_commit:refused',
    'input_submit:queued',
    'input_submit:refused',
    'input_cancel:cancelled',
    'input_cancel:not_found',
    'approval_changed:recorded',
    'publication_changed:recorded',
    'merge_observed:recorded',
    'source_forgotten:recorded'
  )),
  execution_generation INTEGER CHECK (execution_generation IS NULL OR execution_generation BETWEEN 2 AND 9007199254740991),
  received_at INTEGER NOT NULL CHECK (received_at BETWEEN 1 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (sender, job_id),
  CHECK ((state = 'confirmed') = (outcome IS NOT NULL)),
  CHECK ((action = 'release_prepare' AND outcome IS 'prepared') = (execution_generation IS NOT NULL))
) STRICT, WITHOUT ROWID;

-- 같은 (보낸 쪽, job_id)는 한 줄이다. INSERT OR REPLACE는 기존 줄을 지우고 넣는데 recursive_triggers가 꺼져 있으면 DELETE 트리거가
-- 돌지 않으므로 INSERT에서 따로 막는다(판 1의 publications와 같은 까닭).
CREATE TRIGGER frontdoor_received_jobs_no_replace BEFORE INSERT ON frontdoor_received_jobs
WHEN EXISTS (SELECT 1 FROM frontdoor_received_jobs j WHERE j.sender = NEW.sender AND j.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_job_fixed');
END;

-- 식별(보낸 쪽·job_id·동작·digest)과 받은 시각은 바뀌지 않고, 확정된 줄은 아무 칸도 바뀌지 않는다.
CREATE TRIGGER frontdoor_received_jobs_fixed BEFORE UPDATE ON frontdoor_received_jobs
WHEN OLD.state = 'confirmed' OR NEW.sender IS NOT OLD.sender OR NEW.job_id IS NOT OLD.job_id OR NEW.action IS NOT OLD.action
  OR NEW.request_digest IS NOT OLD.request_digest OR NEW.received_at IS NOT OLD.received_at
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_job_fixed');
END;

CREATE TRIGGER frontdoor_received_jobs_permanent BEFORE DELETE ON frontdoor_received_jobs
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_job_fixed');
END;

-- 감독이 현관에 낸 효과마다 한 줄. recipient는 계약의 당사자 이름이다.
-- - action: 감독만 내는 효과 동작 넷. request_digest: 낸 봉투의 body_digest. 같은 작업의 재전송은 같은 본문이라 같은 값이다.
-- - recorded_at: 적은 시각(감독의 시계). 싣기 전에 적으므로 실렸다는 뜻이 아니다.
CREATE TABLE frontdoor_sent_jobs (
  recipient TEXT NOT NULL CHECK (recipient IN ('front-door')),
  job_id TEXT NOT NULL CHECK (length(job_id) = 36 AND job_id NOT GLOB '*[^0-9a-f-]*'),
  action TEXT NOT NULL CHECK (action IN ('reply_candidate', 'approval_card_request', 'publication_candidate', 'progress_update')),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  recorded_at INTEGER NOT NULL CHECK (recorded_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (recipient, job_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER frontdoor_sent_jobs_no_replace BEFORE INSERT ON frontdoor_sent_jobs
WHEN EXISTS (SELECT 1 FROM frontdoor_sent_jobs j WHERE j.recipient = NEW.recipient AND j.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_job_fixed');
END;

CREATE TRIGGER frontdoor_sent_jobs_fixed BEFORE UPDATE ON frontdoor_sent_jobs
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_job_fixed');
END;

CREATE TRIGGER frontdoor_sent_jobs_permanent BEFORE DELETE ON frontdoor_sent_jobs
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_job_fixed');
END;
