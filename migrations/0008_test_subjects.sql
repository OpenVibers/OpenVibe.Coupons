-- phase: expand
-- Test/QA account subjects from OpenVibe.Network's identity authority (users.is_test), cached so public feed queries
-- can leave QA-authored coupons out in SQL without asking Network on every read. Subject ids only, no names/content.
CREATE TABLE IF NOT EXISTS test_subject (
    subject text COLLATE "C" PRIMARY KEY,
    seen_at bigint NOT NULL
);
