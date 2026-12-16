'use strict';
// A coupon's headline keeps the source's "up to" (12-16, Codex's UI note #1345: Nike's "Up to 60% off + extra 25% off +
// free shipping" was headlined "60% off", Ashford's "Up to 84% off" as "84% off"). A plain rate stays plain.
const assert = require('assert');
const { headline } = require('../server/render/pages');
assert.strictEqual(headline({ title: 'Up to 60% off + extra 25% off + free shipping' }), 'Up to 60% off');
assert.strictEqual(headline({ title: 'Up to 84% off watches' }), 'Up to 84% off');
assert.strictEqual(headline({ title: 'Save up to $50 off your order' }), 'Up to $50 off');
assert.strictEqual(headline({ title: '40% off sitewide' }), '40% off', 'a plain rate');
assert.strictEqual(headline({ title: '$16 off $80' }), '$16 off');
assert.strictEqual(headline({ title: 'Free shipping on orders over $50' }), 'Free shipping');
console.log('headline-up-to: a qualified rate keeps its Up to; a plain one stays plain');
