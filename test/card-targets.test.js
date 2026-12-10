'use strict';
// A code's card on a touch screen (12-09, UI note #375: the Details row measured 298 x 35 px and It worked 94 x 40;
// both repeat on every code of a shop). Each is a 44 px target, and Details stays a list item, so its marker stays.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'coupons.css'), 'utf8');
const blocks = css.match(/@media \(pointer: coarse\) \{[\s\S]*?\n\}/g) || [];
const block = blocks.find((b) => b.includes('.cpn-more > summary'));
assert.ok(block, 'a touch-screen rule for the card');
assert.match(block, /\.cpn-more > summary \{[^}]*min-height: 44px/, 'Details is at least 44 px tall');
assert.ok(!/\.cpn-more > summary \{[^}]*display:/.test(block), 'Details keeps its disclosure marker (no display change)');
assert.match(block, /\.cpn-vote \{[^}]*min-height: 44px/, 'It worked is at least 44 px tall');
console.log('card-targets: Details and It worked are 44 px on a touch screen: passed');
