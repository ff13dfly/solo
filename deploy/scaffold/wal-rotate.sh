#!/bin/bash
# wal-rotate.sh — WAL 归档轮转 + 冷归档压缩 + 可选本盘封顶 + Redis 快照留存
#
# 为什么是两件事、为什么节奏不同：
#   · WAL 归档（logs/wal/{year}/{date}.log）与冷归档（logs/archive/*.jsonl）是**只增不删的审计流水**。
#     过了写入窗口就不再被追加 → 可以安全压缩（实测 gzip 10~13:1）。默认只压缩/搬走、永不删除；
#     无外挂冷存盘的单机盒子可显式传入 `--purge-days <N>` 清理超过 N 天的 `.gz`。
#   · Redis 快照（RDB）是**当前状态的备份**。它的目标是「能恢复到最近一刻」，
#     所以频率该按你能接受的丢失窗口来定（日级起步），跟 WAL 的月度归档不是一回事。
#     ⚠️ 按月备份 Redis = 最多丢一个月的业务数据，多数场景都太粗。
#
# 用法：
#   deploy/wal-rotate.sh                      # 压缩 7 天前的 WAL 与往月 archive/*.jsonl
#   deploy/wal-rotate.sh --days 30            # 改 WAL 保留窗口（支持 0，自动保护本地+UTC 当天）
#   deploy/wal-rotate.sh --dest /mnt/cold     # 压缩后搬到冷存（搬走才真正释放本盘）
#   deploy/wal-rotate.sh --purge-days 60      # 可选：删除超过 60 天的历史 .gz（默认 0 永不删）
#   deploy/wal-rotate.sh --redis              # 顺带做一次 Redis RDB 快照
#   deploy/wal-rotate.sh --redis-only         # 只做 Redis 快照
#   deploy/wal-rotate.sh --dry-run            # 只打印，不动文件
#
# 定时：Linux（N100/VPS）用 systemd timer；
#   🔴 macOS 不要用 cron/launchd —— TCC 会静默拦掉后台任务访问 ~/Desktop，
#      把它挂在某个从终端启动的常驻栈的生命周期里（见全局 CLAUDE.md）。
set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
ROOT_DIR="$( dirname "$SCRIPT_DIR" )"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
log_info()  { printf "${GREEN}✓ %s${NC}\n" "$1"; }
log_warn()  { printf "${YELLOW}⚠ %s${NC}\n" "$1"; }
log_error() { printf "${RED}✗ %s${NC}\n" "$1"; }

RETAIN_DAYS=7
PURGE_DAYS=0
DEST=""
DO_REDIS=0
REDIS_ONLY=0
DRY_RUN=0

require_non_neg_int() {
    local flag="$1" val="${2:-}"
    if [[ ! "$val" =~ ^[0-9]+$ ]]; then
        log_error "$flag 必须是非负整数，收到: '$val'"
        exit 2
    fi
}

canonical_path() {
    local p="$1"
    if [ -d "$p" ]; then
        (cd "$p" 2>/dev/null && pwd -P)
        return 0
    fi
    local parent base resolved_parent
    parent=$(dirname -- "$p")
    base=$(basename -- "$p")
    if [ -d "$parent" ]; then
        resolved_parent=$(cd "$parent" 2>/dev/null && pwd -P)
        printf '%s/%s\n' "${resolved_parent%/}" "$base"
        return 0
    fi
    printf '%s\n' "${p%/}"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --days)
            [ $# -ge 2 ] || { log_error "--days 缺少参数"; exit 2; }
            require_non_neg_int "--days" "$2"
            RETAIN_DAYS="$2"; shift 2 ;;
        --purge-days)
            [ $# -ge 2 ] || { log_error "--purge-days 缺少参数"; exit 2; }
            require_non_neg_int "--purge-days" "$2"
            PURGE_DAYS="$2"; shift 2 ;;
        --dest)
            [ $# -ge 2 ] || { log_error "--dest 缺少参数"; exit 2; }
            if [ -z "$2" ] || [[ "$2" == -* ]]; then
                log_error "--dest 必须是非空目录路径，收到: '$2'"
                exit 2
            fi
            DEST="$2"; shift 2 ;;
        --redis)      DO_REDIS=1; shift ;;
        --redis-only) DO_REDIS=1; REDIS_ONLY=1; shift ;;
        --dry-run)    DRY_RUN=1; shift ;;
        -h|--help)    sed -n '2,24p' "$0"; exit 0 ;;
        *) log_error "未知参数: $1"; exit 2 ;;
    esac
done

# .env 的值按约定是单引号包裹（见全局 CLAUDE.md 红线）——手写解析必须剥引号，
# 否则会把引号连着值一起当密码用（症状是 NOAUTH，看起来像密码错）。
env_get() {
    local key="$1" file="$ROOT_DIR/.env"
    [ -f "$file" ] || return 0
    sed -n "s/^${key}=//p" "$file" | tail -1 | sed "s/^\(['\"]\)\(.*\)\1$/\2/"
}

# LOG_DIR 与 api/library/logger.js 的解析顺序保持一致：env > 仓库根 logs/
LOG_DIR="${LOG_DIR:-$(env_get LOG_DIR)}"
LOG_DIR="${LOG_DIR:-$ROOT_DIR/logs}"
WAL_DIR="$LOG_DIR/wal"
ARCHIVE_DIR="$LOG_DIR/archive"

# 校验 --dest 不能与 LOG_DIR/WAL_DIR/ARCHIVE_DIR 重叠，防止递归自嵌套或被 --purge-days 自删
if [ -n "$DEST" ]; then
    C_LOG=$(canonical_path "$LOG_DIR")
    C_WAL=$(canonical_path "$WAL_DIR")
    C_ARC=$(canonical_path "$ARCHIVE_DIR")
    C_DEST=$(canonical_path "$DEST")
    if [ "$C_DEST" = "$C_LOG" ] || [ "$C_DEST" = "$C_WAL" ] || [ "$C_DEST" = "$C_ARC" ] \
        || [[ "$C_DEST" == "$C_WAL/"* ]] || [[ "$C_DEST" == "$C_ARC/"* ]]; then
        log_error "--dest 不能与归档目录重叠或位于 wal/archive 内部：$DEST"
        exit 2
    fi
fi

# 安全压缩单个文件：
#   1) 全程在 if 内运行，单文件失败绝不因 set -e 中止后续文件/清理/快照；
#   2) 先写临时 .gz.tmp.$$ 并 gzip -t 校验；
#   3) 若目标 .gz 已存在（例如按 stamp 迟到补写的历史 WAL），以 RFC 1952 多成员安全追加合并，
#      绝不覆写破坏已有审计历史，也绝不在异常分支误删已有 .gz。
# 用法：compress_file_safe <file> <out_freed_kb_var_name>
LAST_FREED_KB=0
compress_file_safe() {
    local f="$1"
    LAST_FREED_KB=0
    local before_kb after_kb delta_kb tmp merged
    before_kb=$(du -k -- "$f" 2>/dev/null | cut -f1) || return 1
    tmp="${f}.gz.tmp.$$"
    if ! gzip -c -- "$f" > "$tmp" 2>/dev/null; then
        log_error "  gzip 压缩失败，保留原件：$f"
        rm -f -- "$tmp"
        return 1
    fi
    if ! gzip -t -- "$tmp" 2>/dev/null; then
        log_error "  gzip 校验失败，保留原件：$f"
        rm -f -- "$tmp"
        return 1
    fi
    after_kb=$(du -k -- "$tmp" 2>/dev/null | cut -f1) || after_kb=0
    if [ -e "${f}.gz" ]; then
        merged="${f}.gz.merge.$$"
        if cat -- "${f}.gz" "$tmp" > "$merged" 2>/dev/null && gzip -t -- "$merged" 2>/dev/null; then
            mv -f -- "$merged" "${f}.gz"
            rm -f -- "$tmp"
        else
            log_error "  合并既有归档失败，保留原件与既有 .gz：$f"
            rm -f -- "$tmp" "$merged"
            return 1
        fi
    else
        mv -f -- "$tmp" "${f}.gz"
    fi
    rm -f -- "$f"
    delta_kb=$((before_kb - after_kb))
    if [ "$delta_kb" -gt 0 ]; then
        LAST_FREED_KB="$delta_kb"
    fi
    return 0
}

echo "========================================"
echo "  Solo WAL 轮转 / 快照"
echo "  归档目录 : $LOG_DIR"
echo "  保留窗口 : ${RETAIN_DAYS} 天（更老的压缩）"
[ "$PURGE_DAYS" -gt 0 ] && echo "  本盘封顶 : 清理 > ${PURGE_DAYS} 天的历史 .gz"
[ -n "$DEST" ] && echo "  冷存目标 : $DEST"
[ "$DRY_RUN" = "1" ] && echo "  模式     : DRY-RUN（不改动任何文件）"
echo "========================================"

# ── 1. WAL 日志与 entity.compact 冷归档压缩 ─────────────────────────────────
if [ "$REDIS_ONLY" = "0" ]; then
    # logger.js insert() 使用 UTC 日期，insertMany() 使用本地时区；
    # 同时保护本地与 UTC 当天（以及 archive 的本地与 UTC 当月），防止凌晨跨日误压活跃文件。
    TODAY_LOCAL=$(date +%Y-%m-%d)
    TODAY_UTC=$(date -u +%Y-%m-%d)
    MONTH_LOCAL=$(date +%Y-%m)
    MONTH_UTC=$(date -u +%Y-%m)

    if [ ! -d "$WAL_DIR" ]; then
        log_warn "没有 $WAL_DIR，跳过 WAL 轮转（栈还没写过账本？）"
    else
        COMPRESSED=0; SKIPPED=0; FREED_KB=0

        # find -H 仅跟随根路径符号链接（避免 logs/wal 为软链时静默跳过），-print0 兼容特殊文件名。
        while IFS= read -r -d '' f; do
            base=$(basename -- "$f" .log)
            if [ "$base" = "$TODAY_LOCAL" ] || [ "$base" = "$TODAY_UTC" ]; then
                SKIPPED=$((SKIPPED+1)); continue      # 当天活跃文件（本地或 UTC）仍在写入
            fi
            before_kb=$(du -k -- "$f" 2>/dev/null | cut -f1) || continue
            echo "→ 压缩 $base.log ($(( before_kb / 1024 )) MB)"
            if [ "$DRY_RUN" = "0" ]; then
                if compress_file_safe "$f"; then
                    FREED_KB=$((FREED_KB + LAST_FREED_KB))
                    COMPRESSED=$((COMPRESSED+1))
                fi
            else
                COMPRESSED=$((COMPRESSED+1))
            fi
        done < <(find -H "$WAL_DIR" -name '*.log' -type f -mtime +"$RETAIN_DAYS" -print0 2>/dev/null)

        # 索引文件同理（它占总量约 1/3，别漏）
        while IFS= read -r -d '' f; do
            base=$(basename -- "$f" .index)
            if [ "$base" = "$TODAY_LOCAL" ] || [ "$base" = "$TODAY_UTC" ]; then
                continue
            fi
            echo "→ 压缩 $base.index"
            if [ "$DRY_RUN" = "0" ]; then
                compress_file_safe "$f" || true
            fi
        done < <(find -H "$WAL_DIR" -name '*.index' -type f -mtime +"$RETAIN_DAYS" -print0 2>/dev/null)

        log_info "压缩 $COMPRESSED 个 WAL 日志文件，跳过 $SKIPPED 个（当天活跃），释放约 $((FREED_KB / 1024)) MB"
    fi

    # ── 1b. entity.compact() 月度冷归档 logs/archive/*.jsonl 压缩 ───────────
    if [ -d "$ARCHIVE_DIR" ]; then
        ARC_COMPRESSED=0; ARC_SKIPPED=0; ARC_FREED_KB=0
        # -mmin +10 避免月末 23:59:59 启动的 compact() 仍在跨零点追加写时被误压
        while IFS= read -r -d '' f; do
            fname=$(basename -- "$f")
            if [[ "$fname" =~ -([0-9]{4}-[0-9]{2})\.jsonl$ ]]; then
                fmonth="${BASH_REMATCH[1]}"
                if [ "$fmonth" = "$MONTH_LOCAL" ] || [ "$fmonth" = "$MONTH_UTC" ]; then
                    ARC_SKIPPED=$((ARC_SKIPPED+1)); continue
                fi
            else
                # 非标准月度命名的 jsonl 保守跳过，避免误压未知活跃文件
                ARC_SKIPPED=$((ARC_SKIPPED+1)); continue
            fi
            before_kb=$(du -k -- "$f" 2>/dev/null | cut -f1) || continue
            echo "→ 压缩冷归档 $fname ($(( before_kb / 1024 )) MB)"
            if [ "$DRY_RUN" = "0" ]; then
                if compress_file_safe "$f"; then
                    ARC_FREED_KB=$((ARC_FREED_KB + LAST_FREED_KB))
                    ARC_COMPRESSED=$((ARC_COMPRESSED+1))
                fi
            else
                ARC_COMPRESSED=$((ARC_COMPRESSED+1))
            fi
        done < <(find -H "$ARCHIVE_DIR" -maxdepth 1 -name '*.jsonl' -type f -mmin +10 -print0 2>/dev/null)

        log_info "压缩 $ARC_COMPRESSED 个冷归档 .jsonl，跳过 $ARC_SKIPPED 个（当月活跃），释放约 $((ARC_FREED_KB / 1024)) MB"
    fi

    # ── 2. 搬到冷存（只有搬走才真正释放本盘）──────────────────────────────
    if [ -n "$DEST" ]; then
        if [ "$DRY_RUN" = "0" ]; then
            mkdir -p -- "$DEST"
            # --remove-source-files 只搬已压缩的，原始 .log / .jsonl 永远不参与
            if [ -d "$WAL_DIR" ]; then
                rsync -a --remove-source-files --include='*/' --include='*.gz' --exclude='*' \
                    "$WAL_DIR/" "$DEST/" && log_info "已搬运 WAL 压缩文件到 $DEST"
            fi
            if [ -d "$ARCHIVE_DIR" ]; then
                mkdir -p -- "$DEST/archive"
                rsync -a --remove-source-files --include='*.gz' --exclude='*' \
                    "$ARCHIVE_DIR/" "$DEST/archive/" && log_info "已搬运冷归档压缩文件到 $DEST/archive"
            fi
        else
            echo "   [dry-run] mkdir -p $DEST"
            [ -d "$WAL_DIR" ] && echo "   [dry-run] rsync $WAL_DIR/*.gz → $DEST/"
            [ -d "$ARCHIVE_DIR" ] && echo "   [dry-run] rsync $ARCHIVE_DIR/*.gz → $DEST/archive/"
        fi
    fi

    # ── 2b. 可选本盘封顶清理（默认 PURGE_DAYS=0 永不删除）───────────────────
    if [ "$PURGE_DAYS" -gt 0 ]; then
        PURGED=0
        if [ -d "$WAL_DIR" ]; then
            while IFS= read -r -d '' gz; do
                if [ "$DRY_RUN" = "1" ]; then
                    echo "   [dry-run] purge $gz"
                else
                    rm -f -- "$gz"
                fi
                PURGED=$((PURGED+1))
            done < <(find -H "$WAL_DIR" -name '*.gz' -type f -mtime +"$PURGE_DAYS" -print0 2>/dev/null)
        fi
        if [ -d "$ARCHIVE_DIR" ]; then
            while IFS= read -r -d '' gz; do
                if [ "$DRY_RUN" = "1" ]; then
                    echo "   [dry-run] purge $gz"
                else
                    rm -f -- "$gz"
                fi
                PURGED=$((PURGED+1))
            done < <(find -H "$ARCHIVE_DIR" -maxdepth 1 -name '*.gz' -type f -mtime +"$PURGE_DAYS" -print0 2>/dev/null)
        fi
        log_info "本盘封顶清理（>${PURGE_DAYS}天 .gz）：${PURGED} 个文件"
    fi

    # ── 3. 磁盘水位（与 archiver 的告警同源，这里给人看）────────────────────
    if [ -d "$LOG_DIR" ]; then
        DF_PARSED=$(df -Pk -- "$LOG_DIR/" 2>/dev/null | tail -1 | awk '{
            for (i = NF; i >= 2; i--) {
                if ($i ~ /^[0-9]+%$/) {
                    pct = $i; gsub(/%/, "", pct);
                    print $(i-1), pct;
                    exit;
                }
            }
        }') || DF_PARSED=""
        AVAIL=$(printf '%s' "$DF_PARSED" | awk '{print $1}')
        PCT=$(printf '%s' "$DF_PARSED" | awk '{print $2}')
        USED_KB=$(du -sk -- "$LOG_DIR/" 2>/dev/null | cut -f1) || USED_KB=0
        USED_MB=$(( ${USED_KB:-0} / 1024 ))
        if [[ "${AVAIL:-}" =~ ^[0-9]+$ ]] && [[ "${PCT:-}" =~ ^[0-9]+$ ]]; then
            FREE_PCT=$((100 - PCT))
            echo "   归档现占 ${USED_MB} MB，所在盘剩余 $((AVAIL / 1024)) MB（${FREE_PCT}%）"
            [ "$FREE_PCT" -le 15 ] && log_warn "磁盘余量低——WAL 与 Redis 持久化、服务日志同盘，满盘会拖垮整栈"
            [ "$FREE_PCT" -le 5 ]  && log_error "磁盘余量危急，立即处理"
        else
            echo "   归档现占 ${USED_MB} MB"
        fi
    fi
fi

# ── 4. Redis 快照（可选，节奏应比 WAL 归档快得多）─────────────────────────
if [ "$DO_REDIS" = "1" ]; then
    echo ""
    echo "── Redis 快照 ──"
    REDIS_URL_VAL="${REDIS_URL:-$(env_get REDIS_URL)}"
    REDIS_PASSWORD_VAL="${REDIS_PASSWORD:-$(env_get REDIS_PASSWORD)}"
    PORT=$(echo "$REDIS_URL_VAL" | sed -n 's#.*:\([0-9]\{4,5\}\).*#\1#p')
    PORT="${PORT:-6379}"
    SNAP_DIR="${DEST:-$ROOT_DIR/backup}/redis"

    # 密码从 .env 直取、只进本进程环境；别用 redis-cli -a（会把密码泄进 ps）
    [ -n "$REDIS_PASSWORD_VAL" ] && export REDISCLI_AUTH="$REDIS_PASSWORD_VAL"

    if ! redis-cli -p "$PORT" ping >/dev/null 2>&1; then
        log_error "连不上 Redis :$PORT，跳过快照"
    else
        if [ "$DRY_RUN" = "1" ]; then
            echo "   [dry-run] mkdir -p $SNAP_DIR"
        else
            mkdir -p -- "$SNAP_DIR"
        fi
        RDB_PATH=$(redis-cli -p "$PORT" CONFIG GET dir | tail -1)/$(redis-cli -p "$PORT" CONFIG GET dbfilename | tail -1)
        echo "→ BGSAVE（源 RDB: $RDB_PATH）"
        if [ "$DRY_RUN" = "0" ]; then
            LAST=$(redis-cli -p "$PORT" LASTSAVE)
            redis-cli -p "$PORT" BGSAVE >/dev/null
            # 等落盘：LASTSAVE 变化才算数（rdb_changes_since_last_save 归零同理）
            for _ in $(seq 1 120); do
                sleep 1
                NOW=$(redis-cli -p "$PORT" LASTSAVE)
                [ "$NOW" != "$LAST" ] && break
            done
            if [ "$NOW" = "$LAST" ]; then
                log_error "BGSAVE 120s 未完成，快照可能不完整——请手工检查"
            else
                STAMP=$(date +%Y%m%d-%H%M%S)
                cp -- "$RDB_PATH" "$SNAP_DIR/dump-$STAMP.rdb"
                gzip -f -- "$SNAP_DIR/dump-$STAMP.rdb"
                log_info "快照 → $SNAP_DIR/dump-$STAMP.rdb.gz ($(du -h -- "$SNAP_DIR/dump-$STAMP.rdb.gz" | cut -f1))"
            fi
        fi
    fi
fi

echo "========================================"
