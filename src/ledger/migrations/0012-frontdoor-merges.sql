-- 판 12: 현관이 알린 병합 관측(merge_observed)의 받은 사실. 병합 뒤 확인 전(O16 전)에는 받은 사실(게시 작업 번호·커밋·병합 시각)만
-- 적는다(D-215). 병합 뒤 확인의 확인 내용·기한·영수증(post_merge_ 묶음)은 O16이 이 표를 읽어 만들고, 여기서 그 칸을 추측해 두지 않는다.
-- merged_at은 그 기한의 기준이라 잃으면 안 된다: 받은 효과 줄(판 11)에는 커밋·시각 칸이 없어 이 표가 없으면 남지 않는다.
-- 감독이 낸 적 없는 게시 작업 번호를 가리키는 사실도 적되 대상 모름으로 두고 아무것에도 적용하지 않는다(D-214). 그래서 한 게시에
-- 적용된 병합은 많아야 하나다. 더하기만 한다: 앞 판의 표·트리거는 다시 만들지 않고, 올라간 장부의 새 표는 비어 있다.
-- 줄은 지우거나 고치지 않는다(트리거). 지울 수 있으면 같은 게시의 뒤 사실이 첫 병합인 것처럼 적용된다.

-- 받은 병합 관측마다 한 줄. (sender, job_id)는 그 사실을 받은 효과 줄(frontdoor_received_jobs)이다.
-- - disposition: 받은 때 그 사실이 대상과 어떻게 만났는가. 적은 뒤 바뀌지 않는다.
--   applied: 감독이 낸 게시 요청(frontdoor_sent_jobs의 publication_candidate)이고 그 게시에 적용된 병합이 없었다. 병합 뒤 확인의 재료는 이것뿐이다.
--   unknown_target: 그 작업 번호로 낸 게시 요청이 없다(D-214).
--   duplicate: 그 게시에 같은 커밋·병합 시각의 병합이 이미 적용돼 있다(다른 job_id로 온 같은 사실).
--   conflict: 그 게시에 다른 커밋이나 병합 시각의 병합이 이미 적용돼 있다. 앞의 적용을 덮지 않는다.
CREATE TABLE frontdoor_merge_facts (
  sender TEXT NOT NULL,
  job_id TEXT NOT NULL,
  publication_job_id TEXT NOT NULL CHECK (length(publication_job_id) = 36 AND publication_job_id NOT GLOB '*[^0-9a-f-]*'),
  merge_commit TEXT NOT NULL CHECK (length(merge_commit) = 40 AND merge_commit NOT GLOB '*[^0-9a-f]*'),
  merged_at INTEGER NOT NULL CHECK (merged_at BETWEEN 1 AND 9007199254740991),
  disposition TEXT NOT NULL CHECK (disposition IN ('applied', 'unknown_target', 'duplicate', 'conflict')),
  recorded_at INTEGER NOT NULL CHECK (recorded_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (sender, job_id),
  FOREIGN KEY (sender, job_id) REFERENCES frontdoor_received_jobs (sender, job_id)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX frontdoor_merge_facts_one_applied ON frontdoor_merge_facts (publication_job_id) WHERE disposition = 'applied';

-- 줄은 그 사실의 받은 효과 줄이 아직 확정되지 않은 같은 트랜잭션에서만 들어간다(기록·적용·확정이 한 트랜잭션, 확정된 줄에 뒤늦게
-- 붙이지 못한다). 처리 결과는 넣는 때의 보낸 효과 줄과 적용된 병합으로 다시 계산한 값과 같아야 한다.
CREATE TRIGGER frontdoor_merge_facts_proven BEFORE INSERT ON frontdoor_merge_facts
WHEN NOT EXISTS (
    SELECT 1 FROM frontdoor_received_jobs j
    WHERE j.sender = NEW.sender AND j.job_id = NEW.job_id AND j.action = 'merge_observed' AND j.state = 'pending'
  )
  OR NEW.disposition IS NOT (
    CASE
      WHEN NOT EXISTS (
        SELECT 1 FROM frontdoor_sent_jobs s WHERE s.recipient = NEW.sender AND s.job_id = NEW.publication_job_id AND s.action = 'publication_candidate'
      ) THEN 'unknown_target'
      WHEN NOT EXISTS (SELECT 1 FROM frontdoor_merge_facts m WHERE m.publication_job_id = NEW.publication_job_id AND m.disposition = 'applied') THEN 'applied'
      WHEN EXISTS (
        SELECT 1 FROM frontdoor_merge_facts m
        WHERE m.publication_job_id = NEW.publication_job_id AND m.disposition = 'applied' AND m.merge_commit = NEW.merge_commit AND m.merged_at = NEW.merged_at
      ) THEN 'duplicate'
      ELSE 'conflict'
    END
  )
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_merge_unproven');
END;

-- INSERT OR REPLACE는 기존 줄을 지우고 넣는데 recursive_triggers가 꺼져 있으면 DELETE 트리거가 돌지 않으므로 INSERT에서 따로 막는다.
CREATE TRIGGER frontdoor_merge_facts_no_replace BEFORE INSERT ON frontdoor_merge_facts
WHEN EXISTS (SELECT 1 FROM frontdoor_merge_facts m WHERE m.sender = NEW.sender AND m.job_id = NEW.job_id)
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_merge_fixed');
END;

CREATE TRIGGER frontdoor_merge_facts_fixed BEFORE UPDATE ON frontdoor_merge_facts
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_merge_fixed');
END;

CREATE TRIGGER frontdoor_merge_facts_permanent BEFORE DELETE ON frontdoor_merge_facts
BEGIN
  SELECT RAISE(ABORT, 'frontdoor_merge_fixed');
END;
