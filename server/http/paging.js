'use strict';

/**
 * ?offset= and ?limit= for the JSON lists of a shop's active codes (/m/<slug>.json and /api/v1/merchants/<id>/coupons):
 * offset from 0, limit 1 to 200 and 200 when absent. A value that is not a whole number in range reads as its default;
 * the answer says which page it is.
 */
const PAGE_MAX = 200;

function pageQuery(query) {
    const whole = (v) => (typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : null);
    const limit = whole(query && query.limit);
    return { offset: whole(query && query.offset) ?? 0, limit: limit >= 1 && limit <= PAGE_MAX ? limit : PAGE_MAX };
}

/** The URL of the page after this one, or null when this page reaches the last code. */
function nextPage(base, { offset, limit, shown, total }) {
    return offset + shown < total ? `${base}?offset=${offset + limit}&limit=${limit}` : null;
}

module.exports = { PAGE_MAX, pageQuery, nextPage };
