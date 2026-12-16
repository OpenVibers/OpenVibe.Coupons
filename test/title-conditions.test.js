'use strict';
// Conditions an offer's own title states show with its restrictions (12-16, Codex's UI note #1421: Samsung's card said
// "No restrictions stated" while its title said "Up to $1,075 off w/ trade-in").
const assert = require('assert');
const { titleConditions } = require('../server/render/title-conditions');

assert.deepStrictEqual(titleConditions('Up to $1,075 off w/ trade-in'), ['Needs a trade-in (from the title)']);
assert.deepStrictEqual(titleConditions('$200 off Galaxy S26 with eligible trade-in'), ['Needs a trade-in (from the title)']);
assert.deepStrictEqual(titleConditions('20% off for new customers'), ['New customers only (from the title)']);
assert.deepStrictEqual(titleConditions('20% off for new customers', [{ kind: 'new_customers_only' }]), [], 'never one the restrictions already name');
assert.deepStrictEqual(titleConditions('$5 off, in-store only'), ['In store only (from the title)']);
assert.deepStrictEqual(titleConditions('Free fries with the purchase of a burger'), ['With the purchase of a burger (from the title)']);
assert.deepStrictEqual(titleConditions('15% off sitewide'), [], 'a plain discount states nothing');
assert.deepStrictEqual(titleConditions('Trade-in program guide'), [], 'a trade-in mention is not a condition without "with"');
assert.deepStrictEqual(titleConditions(''), []);

// The description too, and minimum spends (UI note #1427: Macy's app code and Musician's Friend's $199 minimum said none).
const macysTitle = "Macy's In-App Promo Code: Extra $20 off $100 + free shipping w/ $39";
const macysDetails = "Today only, you can download the Macy's app and enter promo code \"APPFINDS\" to get an extra $20 off a $100 purchase. Some exclusions may apply. Star Rewards members will receive free shipping on orders over $39 (it's free to join).";
assert.deepStrictEqual(titleConditions(macysTitle, [], macysDetails), ['In the app only (from the title)', 'Minimum spend $100 (from the title)', 'Exclusions apply (from its details)']);
assert.deepStrictEqual(titleConditions("Musician's Friend Holiday Coupon Deals: 15% off $199+ + free shipping"), ['Minimum spend $199 (from the title)']);
assert.deepStrictEqual(titleConditions('$10 off', [], 'Free shipping on orders over $39.'), [], 'a shipping amount is not the minimum');
assert.deepStrictEqual(titleConditions('$20 off $100', [{ kind: 'min_spend', amount: '$100' }]), [], 'never a minimum the restrictions already state');
assert.deepStrictEqual(titleConditions('Save on orders of $75 or more'), ['Minimum spend $75 (from the title)']);

// Both renderers list them: the store card's limits line and the deal page's list.
const store = require('../server/render/store');
const pages = require('../server/render/pages');
assert.deepStrictEqual(store.restrictionText([], 'Up to $1,075 off w/ trade-in'), ['Needs a trade-in (from the title)']);
const html = String(pages.restrictionsList([], 'Up to $1,075 off w/ trade-in'));
assert.ok(html.includes('<li>Needs a trade-in (from the title)</li>') && !html.includes('No restrictions stated'), html);
assert.ok(String(pages.restrictionsList([], '15% off sitewide')).includes('No restrictions stated'), 'nothing stated is still said');
console.log('title-conditions: a trade-in, new customers, in store, app, members and "with the purchase of" show with the restrictions');
