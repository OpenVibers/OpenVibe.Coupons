-- phase: expand
-- Internal receipt of Coupons codes actually served by GET /api/v1/feed/public, so a code that expires, is disabled,
-- retired or withdrawn is explicitly withdrawn from OpenVibe.Network's public feed (oldest/last/below-window/empty
-- cases and ETag/304 refreshes) and one republished later restores at its original position. Only the coupon id and
-- whether its withdrawal was announced are stored, never title, text, code, shop or identity.
CREATE TABLE IF NOT EXISTS coupon_feed_publications (
    source_id text COLLATE "C" PRIMARY KEY,
    withdrawn boolean NOT NULL DEFAULT false,
    created_at bigint NOT NULL
);
