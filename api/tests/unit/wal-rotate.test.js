/**
 * Hermetic unit tests for deploy/wal-rotate.sh (& scaffold parity):
 *   - UTC + local TODAY protection for active WAL .log/.index files
 *   - logs/archive/*.jsonl compression (skips current local & UTC month, gzips past months)
 *   - --dest moves compressed WAL & archive .gz files
 *   - --purge-days <N> (default 0 = never delete; >0 purges only aged .gz; respects --dry-run)
 *   - invalid --days / --purge-days rejected
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const WAL_ROTATE = path.join(REPO_ROOT, 'deploy/wal-rotate.sh');
const SCAFFOLD_WAL_ROTATE = path.join(REPO_ROOT, 'deploy/scaffold/wal-rotate.sh');

function pad2(n) { return String(n).padStart(2, '0'); }
function formatDate(d, utc = false) {
    const y = utc ? d.getUTCFullYear() : d.getFullYear();
    const m = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
    const day = utc ? d.getUTCDate() : d.getDate();
    return `${y}-${pad2(m)}-${pad2(day)}`;
}
function formatMonth(d, utc = false) {
    const y = utc ? d.getUTCFullYear() : d.getFullYear();
    const m = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
    return `${y}-${pad2(m)}`;
}
function setMtimeDaysAgo(filePath, daysAgo) {
    const t = new Date(Date.now() - daysAgo * 86400 * 1000);
    fs.utimesSync(filePath, t, t);
}

describe('deploy/wal-rotate.sh — timezone safety, archive/*.jsonl compression & --purge-days', () => {
    let tmpDir;
    let logDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-wal-rotate-test-'));
        logDir = path.join(tmpDir, 'logs');
        fs.mkdirSync(path.join(logDir, 'wal', '2026'), { recursive: true });
        fs.mkdirSync(path.join(logDir, 'archive'), { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('deploy/wal-rotate.sh and deploy/scaffold/wal-rotate.sh stay byte-for-byte identical', () => {
        expect(fs.readFileSync(WAL_ROTATE, 'utf8')).toBe(fs.readFileSync(SCAFFOLD_WAL_ROTATE, 'utf8'));
    });

    test('protects both LOCAL and UTC today files even under --days 0 and TZ shift, while compressing older WAL files', () => {
        const now = new Date();
        // Force a timezone where local date != UTC date if needed; we verify using TZ=Pacific/Kiritimati (+14)
        // Compute what local date is in TZ=UTC-14 vs UTC:
        const tz = 'Pacific/Kiritimati'; // UTC+14
        const localDateStr = execFileSync('date', ['+%Y-%m-%d'], { env: { ...process.env, TZ: tz }, encoding: 'utf8' }).trim();
        const utcDateStr = formatDate(now, true);
        const yearLocal = localDateStr.slice(0, 4);
        const yearUtc = utcDateStr.slice(0, 4);

        const localDir = path.join(logDir, 'wal', yearLocal);
        const utcDir = path.join(logDir, 'wal', yearUtc);
        fs.mkdirSync(localDir, { recursive: true });
        fs.mkdirSync(utcDir, { recursive: true });

        const localActiveLog = path.join(localDir, `${localDateStr}.log`);
        const utcActiveLog = path.join(utcDir, `${utcDateStr}.log`);
        const utcActiveIdx = path.join(utcDir, `${utcDateStr}.index`);
        const oldLog = path.join(logDir, 'wal', '2026', '2026-01-10.log');
        const oldIdx = path.join(logDir, 'wal', '2026', '2026-01-10.index');

        fs.writeFileSync(localActiveLog, '{"op":"create"}\n');
        fs.writeFileSync(utcActiveLog, '{"op":"update"}\n');
        fs.writeFileSync(utcActiveIdx, '1|update|K|x\n');
        fs.writeFileSync(oldLog, '{"op":"old"}\n'.repeat(100));
        fs.writeFileSync(oldIdx, '1|old|K|x\n'.repeat(100));

        // Backdate all files to 3 days ago so `-mtime +0` matches them, isolating date-name protection
        for (const f of [localActiveLog, utcActiveLog, utcActiveIdx, oldLog, oldIdx]) {
            setMtimeDaysAgo(f, 3);
        }

        execFileSync('bash', [WAL_ROTATE, '--days', '0'], {
            env: { ...process.env, LOG_DIR: logDir, TZ: tz },
            encoding: 'utf8',
        });

        expect(fs.existsSync(localActiveLog)).toBe(true);
        expect(fs.existsSync(`${localActiveLog}.gz`)).toBe(false);
        expect(fs.existsSync(utcActiveLog)).toBe(true);
        expect(fs.existsSync(`${utcActiveLog}.gz`)).toBe(false);
        expect(fs.existsSync(utcActiveIdx)).toBe(true);
        expect(fs.existsSync(`${utcActiveIdx}.gz`)).toBe(false);

        expect(fs.existsSync(oldLog)).toBe(false);
        expect(fs.existsSync(`${oldLog}.gz`)).toBe(true);
        expect(fs.existsSync(oldIdx)).toBe(false);
        expect(fs.existsSync(`${oldIdx}.gz`)).toBe(true);
    });

    test('compresses past-month logs/archive/*.jsonl while skipping current local/UTC month', () => {
        const now = new Date();
        const curMonthUtc = formatMonth(now, true);
        const curMonthLocal = formatMonth(now, false);

        const activeArcUtc = path.join(logDir, 'archive', `hive-job-${curMonthUtc}.jsonl`);
        const activeArcLocal = path.join(logDir, 'archive', `steward-run-${curMonthLocal}.jsonl`);
        const pastArc = path.join(logDir, 'archive', 'hive-job-2025-11.jsonl');

        fs.writeFileSync(activeArcUtc, '{"id":"cur-utc"}\n');
        fs.writeFileSync(activeArcLocal, '{"id":"cur-local"}\n');
        fs.writeFileSync(pastArc, '{"id":"past"}\n'.repeat(50));
        setMtimeDaysAgo(pastArc, 1);

        execFileSync('bash', [WAL_ROTATE, '--days', '7'], {
            env: { ...process.env, LOG_DIR: logDir },
            encoding: 'utf8',
        });

        expect(fs.existsSync(activeArcUtc)).toBe(true);
        expect(fs.existsSync(`${activeArcUtc}.gz`)).toBe(false);
        expect(fs.existsSync(activeArcLocal)).toBe(true);
        expect(fs.existsSync(`${activeArcLocal}.gz`)).toBe(false);

        expect(fs.existsSync(pastArc)).toBe(false);
        expect(fs.existsSync(`${pastArc}.gz`)).toBe(true);
    });

    test('--purge-days defaults to 0 (keeps all .gz), purges only aged .gz when > 0, and respects --dry-run', () => {
        const oldWalGz = path.join(logDir, 'wal', '2026', '2026-01-01.log.gz');
        const recentWalGz = path.join(logDir, 'wal', '2026', '2026-12-10.log.gz');
        const oldArcGz = path.join(logDir, 'archive', 'hive-job-2025-10.jsonl.gz');
        const rawUncompressed = path.join(logDir, 'wal', '2026', '2026-01-02.log');

        fs.writeFileSync(oldWalGz, 'fake-gz');
        fs.writeFileSync(recentWalGz, 'fake-gz');
        fs.writeFileSync(oldArcGz, 'fake-gz');
        fs.writeFileSync(rawUncompressed, 'raw');

        setMtimeDaysAgo(oldWalGz, 90);
        setMtimeDaysAgo(oldArcGz, 90);
        setMtimeDaysAgo(recentWalGz, 2);
        // keep rawUncompressed recent so --days 30 won't compress it
        setMtimeDaysAgo(rawUncompressed, 1);

        // Default (purge-days=0): keeps everything
        execFileSync('bash', [WAL_ROTATE, '--days', '30'], {
            env: { ...process.env, LOG_DIR: logDir },
            encoding: 'utf8',
        });
        expect(fs.existsSync(oldWalGz)).toBe(true);
        expect(fs.existsSync(oldArcGz)).toBe(true);

        // Dry run with --purge-days 60: still keeps everything
        execFileSync('bash', [WAL_ROTATE, '--days', '30', '--purge-days', '60', '--dry-run'], {
            env: { ...process.env, LOG_DIR: logDir },
            encoding: 'utf8',
        });
        expect(fs.existsSync(oldWalGz)).toBe(true);
        expect(fs.existsSync(oldArcGz)).toBe(true);

        // Real run with --purge-days 60: purges aged .gz only
        execFileSync('bash', [WAL_ROTATE, '--days', '30', '--purge-days', '60'], {
            env: { ...process.env, LOG_DIR: logDir },
            encoding: 'utf8',
        });
        expect(fs.existsSync(oldWalGz)).toBe(false);
        expect(fs.existsSync(oldArcGz)).toBe(false);
        expect(fs.existsSync(recentWalGz)).toBe(true);
        expect(fs.existsSync(rawUncompressed)).toBe(true);
    });

    test('rejects invalid non-integer --purge-days or --days', () => {
        expect(() => execFileSync('bash', [WAL_ROTATE, '--purge-days', '-5'], {
            env: { ...process.env, LOG_DIR: logDir },
            stdio: 'pipe',
        })).toThrow();
        expect(() => execFileSync('bash', [WAL_ROTATE, '--days', 'abc'], {
            env: { ...process.env, LOG_DIR: logDir },
            stdio: 'pipe',
        })).toThrow();
    });

    test('B-P1-1: preserves pre-existing .gz audit history (appends gzip member, never clobbers)', () => {
        const zlib = require('zlib');
        const oldLog = path.join(logDir, 'wal', '2026', '2026-01-15.log');
        const oldGz = `${oldLog}.gz`;

        fs.writeFileSync(oldGz, zlib.gzipSync(Buffer.from('{"line":1}\n')));
        fs.writeFileSync(oldLog, '{"line":2}\n');
        setMtimeDaysAgo(oldLog, 5);

        execFileSync('bash', [WAL_ROTATE, '--days', '0'], {
            env: { ...process.env, LOG_DIR: logDir },
            encoding: 'utf8',
        });

        expect(fs.existsSync(oldLog)).toBe(false);
        expect(fs.existsSync(oldGz)).toBe(true);
        const decompressed = zlib.gunzipSync(fs.readFileSync(oldGz)).toString('utf8');
        expect(decompressed).toContain('{"line":1}');
        expect(decompressed).toContain('{"line":2}');
    });

    test('B-P1-2: traverses symlinked LOG_DIR/wal directory via find -H', () => {
        const realWal = path.join(tmpDir, 'real-wal');
        const linkBase = path.join(tmpDir, 'link-base');
        fs.mkdirSync(path.join(realWal, '2026'), { recursive: true });
        fs.mkdirSync(linkBase, { recursive: true });
        fs.symlinkSync(realWal, path.join(linkBase, 'wal'));

        const oldLog = path.join(realWal, '2026', '2026-01-05.log');
        fs.writeFileSync(oldLog, '{"op":"symlink"}\n');
        setMtimeDaysAgo(oldLog, 5);

        execFileSync('bash', [WAL_ROTATE, '--days', '0'], {
            env: { ...process.env, LOG_DIR: linkBase },
            encoding: 'utf8',
        });

        expect(fs.existsSync(oldLog)).toBe(false);
        expect(fs.existsSync(`${oldLog}.gz`)).toBe(true);
    });

    test('B-P1-3: rejects empty --dest, flag-like --dest, or --dest inside LOG_DIR/wal', () => {
        expect(() => execFileSync('bash', [WAL_ROTATE, '--dest', ''], {
            env: { ...process.env, LOG_DIR: logDir },
            stdio: 'pipe',
        })).toThrow();
        expect(() => execFileSync('bash', [WAL_ROTATE, '--dest', '--dry-run'], {
            env: { ...process.env, LOG_DIR: logDir },
            stdio: 'pipe',
        })).toThrow();
        expect(() => execFileSync('bash', [WAL_ROTATE, '--dest', path.join(logDir, 'wal', 'cold')], {
            env: { ...process.env, LOG_DIR: logDir },
            stdio: 'pipe',
        })).toThrow();
    });
});
