'use strict';
// Size budgets for openvibe.coupons' home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit a little above today's
// measurement; raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// 2026-11-08: openvibe-shared v4.152.0; CI measured JS 372.8 KB raw / 89.2 KB brotli.
// 2026-11-08: openvibe-shared v4.150.0; CI measured JS 370.1 KB raw / 88.6 KB brotli.
// 2026-11-08: openvibe-shared v4.149.0; CI measured JS 369.1 KB raw / 88.5 KB brotli.
const BUDGETS = {
    htmlRawKB: 88, // 88 openvibe-shared v4.534.0 (2026-12-26: measured 87.6, raised by pin-bump from 87.5); 87.5 openvibe-shared v4.529.0 (2026-12-26: measured 87.3, raised by pin-bump from 86.5); 86.5 openvibe-shared v4.518.0 (2026-12-25: measured 86.1, raised by pin-bump from 86); 86 openvibe-shared v4.492.0 (2026-12-23: measured 85.9, raised by pin-bump from 85); 85 openvibe-shared v4.479.0 (2026-12-21: measured 84.6, raised by pin-bump from 82); 82 openvibe-shared v4.422.0 (2026-12-13: measured 81.7, raised by pin-bump from 79); 79 openvibe-shared v4.405.0 (2026-12-11: measured 78.6, raised by pin-bump from 78); 78 openvibe-shared v4.391.0 (2026-12-10: measured 77.7, raised by pin-bump from 77.5); 77.5 openvibe-shared v4.342.0 (2026-11-28: measured 77.1, raised by pin-bump from 77); 77 openvibe-shared v4.336.0 (2026-11-21: measured 76.9, raised by pin-bump from 76.5); 76.5 openvibe-shared v4.291.0 (2026-11-17: measured 76.1, raised by pin-bump from 70.5); 70.5 openvibe-shared v4.285.0 (2026-11-16: measured 70.4, raised by pin-bump from 70); 70 openvibe-shared v4.256.0 (2026-11-14: measured 69.8, raised by pin-bump from 53.5); 53.5 openvibe-shared v4.228.0 (2026-11-12: measured 53.2, raised by pin-bump from 53); 53 openvibe-shared v4.202.0 (2026-11-11: measured 52.8, raised by pin-bump from 52); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 49.9: measured 47.9 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    htmlBrotliKB: 15, // 15 openvibe-shared v4.529.0 (2026-12-26: measured 14.6, raised by pin-bump from 14.5); 14.5 openvibe-shared v4.479.0 (2026-12-21: measured 14.2, raised by pin-bump from 14); 14 openvibe-shared v4.422.0 (2026-12-13: measured 13.8, raised by pin-bump from 13.5); 13.5 no-text-arrows-1123 (2026-11-23: measured 13.1, the drawn arrow in the section links); 13 was the budget before. 13 openvibe-shared v4.291.0 (2026-11-17: measured 12.9, raised by pin-bump from 12.5); 12.5 openvibe-shared v4.256.0 (2026-11-14: measured 12.2, raised by pin-bump from 11.5); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 9.1 Shared 4.15.1 footer; 7.9 with the curated front page; 6.2 (4.5 before the showcase)
    jsFiles: 8, // 8 openvibe-shared v4.583.0 (2026-12-30: measured 8, raised by pin-bump from 7); 7 openvibe-shared v4.576.0 (2026-12-29: measured 7, raised by pin-bump from 6); 6 with the OpenVibe Kit's kit-web.js (Shared 4.20.1, 2026-10-28); 5 (openvibe-shared 2.9 shell: web-runtime.js)
    jsRawKB: 416, // 416: measured 415.8 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 398: measured 390 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 100, // 100: measured 99.6 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 95.4: measured 95.3 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 95.1: measured 93.1 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 6, // 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 4); 4 openvibe-shared v4.547.0 (2026-12-27: measured 4, raised by pin-bump from 3); 3 with the OpenVibe Kit's kit.css on every page (Shared 4.20); 2 (coupons.css + showcase.css, home only)
    cssRawKB: 180.5, // 180.5 openvibe-shared v4.604.0 (2027-01-02: measured 180.2, raised by pin-bump from 180); 180 openvibe-shared v4.600.0 (2027-01-01: measured 180, raised by pin-bump from 179.5); 179.5 openvibe-shared v4.583.0 (2026-12-30: measured 179.1, raised by pin-bump from 179); 179 openvibe-shared v4.576.0 (2026-12-29: measured 178.6, raised by pin-bump from 169.5); 169.5 openvibe-shared v4.567.0 (2026-12-29: measured 169.4, raised by pin-bump from 169); 169 openvibe-shared v4.561.0 (2026-12-28: measured 168.7, raised by pin-bump from 168.5); 168.5 openvibe-shared v4.559.0 (2026-12-28: measured 168.4, raised by pin-bump from 167); 167 openvibe-shared v4.549.0 (2026-12-27: measured 166.6, raised by pin-bump from 166); 166 openvibe-shared v4.547.0 (2026-12-27: measured 165.6, raised by pin-bump from 139); 139 openvibe-shared v4.518.0 (2026-12-25: measured 138.8, raised by pin-bump from 138.5); 138.5 openvibe-shared v4.515.0 (2026-12-24: measured 138.4, raised by pin-bump from 138); 138 openvibe-shared v4.502.0 (2026-12-24: measured 137.6, raised by pin-bump from 137.5); 137.5 openvibe-shared v4.472.0 (2026-12-19: measured 137.3, raised by pin-bump from 135); 135 openvibe-shared v4.459.0 (2026-12-17: measured 134.7, raised by pin-bump from 134.5); 134.5 (2026-12-16: measured 134.1 after the submit 44 px targets, UI note #766); 134 openvibe-shared v4.444.0 (2026-12-16: measured 133.7, raised by pin-bump from 133); 133 openvibe-shared v4.434.0 (2026-12-14: measured 132.9, raised by pin-bump from 128); 128 the card's 44 px targets on a touch screen (2026-12-09: measured 127.7, UI note #375); 127.5 openvibe-shared v4.386.0 (2026-12-09: measured 127.3, raised by pin-bump from 127); 127 the submit form (2026-12-09: measured 126.6, UI note #64); 125.5 openvibe-shared v4.378.0 (2026-12-09: measured 125.3, raised by pin-bump from 125); 125 openvibe-shared v4.366.1 (2026-12-06: measured 124.8, raised by pin-bump from 123); 123 openvibe-shared v4.350.0 (2026-11-29: measured 122.6, raised by pin-bump from 122.5); 122.5 openvibe-shared v4.345.0 (2026-11-28: measured 122.3, raised by pin-bump from 122); 122 no-text-arrows-1123 (2026-11-23: measured 121.8, the breadcrumbs' drawn chevron); 121.5 openvibe-shared v4.291.0 (2026-11-17: measured 121.1, raised by pin-bump from 114); 114 openvibe-shared v4.285.0 (2026-11-16: measured 113.8, raised by pin-bump from 112.5); 112.5 openvibe-shared v4.284.0 (2026-11-16: measured 112.4, raised by pin-bump from 110); 110 openvibe-shared v4.259.0 (2026-11-15: measured 109.6, raised by pin-bump from 109.5); 109.5 openvibe-shared v4.256.0 (2026-11-14: measured 109.5, raised by pin-bump from 108.5); 108.5 openvibe-shared v4.249.0 (2026-11-14: measured 108.2, raised by pin-bump from 106.5); 106.5 openvibe-shared v4.248.0 (2026-11-14: measured 106.2, raised by pin-bump from 104); 104 openvibe-shared v4.228.0 (2026-11-12: measured 103.8, raised by pin-bump from 100.3); 100.3: measured 95.3 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 32.5, // 32.5 openvibe-shared v4.576.0 (2026-12-29: measured 32.2, raised by pin-bump from 30); 30 openvibe-shared v4.554.0 (2026-12-27: measured 29.6, raised by pin-bump from 29.5); 29.5 openvibe-shared v4.547.0 (2026-12-27: measured 29.3, raised by pin-bump from 24.5); 24.5 openvibe-shared v4.472.0 (2026-12-19: measured 24.1, raised by pin-bump from 24); 24 openvibe-shared v4.434.0 (2026-12-14: measured 23.6, raised by pin-bump from 23); 23 the submit form (2026-12-09: measured 22.7, UI note #64); 22.5 openvibe-shared v4.366.1 (2026-12-06: measured 22.3, raised by pin-bump from 22); 22 openvibe-shared v4.291.0 (2026-11-17: measured 21.7, raised by pin-bump from 21); 21: measured 20.7 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 20.5: measured 19.3 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    externalFiles: 1,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '',
            COUPONS_PGLITE_DIR: pgliteDir, COUPONS_WORKER: 'off',
            OV_SOURCES_INTERNAL_URL: '', EVENTS_URL: '', INDEXNOW_KEY: '',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 150 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (COUPONS_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
