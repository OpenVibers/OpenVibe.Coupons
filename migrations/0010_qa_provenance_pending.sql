-- phase: expand
-- A person can submit while identity is temporarily unavailable. NULL is unconfirmed (not affirmative
-- ordinary provenance); importer/system rows and existing history keep their previous flags.
ALTER TABLE coupons ALTER COLUMN qa DROP NOT NULL;
ALTER TABLE coupon_sources ALTER COLUMN qa DROP NOT NULL;
