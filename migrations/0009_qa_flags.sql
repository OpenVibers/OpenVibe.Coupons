-- phase: expand
-- Durable, non-identifying QA markers on catalogue records. QA accounts are identified by Network's is_test list
-- (test_subject) and by the QA username prefix at submission time; the flags preserve QA-only exclusion after
-- account erasure anonymizes created_by/submitted_by and deletes the test_subject row. A non-QA live source on a
-- coupon is independent evidence and keeps an offer eligible (mixed evidence is not hidden by QA evidence).
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS qa boolean NOT NULL DEFAULT false;
ALTER TABLE coupon_sources ADD COLUMN IF NOT EXISTS qa boolean NOT NULL DEFAULT false;

-- Backfill currently known QA records while their identities are still present.
UPDATE coupons c SET qa = true
    WHERE EXISTS (SELECT 1 FROM test_subject ts WHERE ts.subject = c.created_by);
UPDATE coupon_sources s SET qa = true
    WHERE EXISTS (SELECT 1 FROM test_subject ts WHERE ts.subject = s.submitted_by);
