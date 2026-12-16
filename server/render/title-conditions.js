'use strict';
/**
 * Conditions an offer's own title states (12-16, Codex's UI note #1421: Samsung's card said "Up to $1,075 off" and "No
 * restrictions stated" while its title said "w/ trade-in"). Only plain, common conditions, each said once, and never one
 * the stored restrictions already name. Each is marked as read from the title.
 */
const RULES = [
    { re: /\b(?:w\/|with)\s+(?:a\s+|an\s+|your\s+|eligible\s+|qualifying\s+)*trade[- ]?in\b/i, text: 'Needs a trade-in', key: /trade[- ]?in/i },
    { re: /\bnew\s+(?:customers?|members?|users?|subscribers?|accounts?)\b/i, text: 'New customers only', key: /new\s+(?:customer|member|user|subscriber|account)/i, kind: 'new_customers_only' },
    { re: /\bin[- ]store\s+only\b/i, text: 'In store only', key: /in[- ]store/i },
    { re: /\b(?:in[- ]app|app)\s+only\b|\bon\s+the\s+app\b|\bin\s+the\s+app\b/i, text: 'In the app only', key: /\bapp\b/i },
    { re: /\b(?:members?|membership)\s+(?:only|required)\b|\bfor\s+members\b/i, text: 'Members only', key: /member/i },
];

/** The conditions the title states that the restrictions do not already: ['Needs a trade-in (from the title)', …]. */
function titleConditions(title, restrictions = []) {
    const t = String(title || '');
    if (!t) return [];
    const said = (restrictions || []).map((r) => `${r.kind || ''} ${r.value || ''}`).join(' ');
    const kinds = new Set((restrictions || []).map((r) => r.kind));
    const out = [];
    for (const r of RULES) {
        if (!r.re.test(t)) continue;
        if ((r.kind && kinds.has(r.kind)) || r.key.test(said)) continue;
        out.push(`${r.text} (from the title)`);
    }
    // "with the purchase of …": what must be bought, in the title's own words.
    const buy = /\bwith\s+(?:the\s+)?purchase\s+of\s+([^,;.()]{3,40})/i.exec(t);
    if (buy && !/purchase/i.test(said)) out.push(`With the purchase of ${buy[1].trim()} (from the title)`);
    return out;
}

module.exports = { titleConditions };
