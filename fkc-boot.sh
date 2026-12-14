#!/bin/sh

directory=/data/opt/fuckcensor
vendor=/system/vendor/quasar
target=$vendor/launch.json
overlay=$directory/launch-fkc.json

matches() {
    checksum=$(busybox sha256sum "$1" 2>/dev/null) || return 1
    [ "${checksum%% *}" = "$2" ]
}

mounted() {
    busybox awk -v file="$target" '$5 == file {found=1} END {exit !found}' /proc/self/mountinfo
}

ours() {
    mounted &&
        origin=$(busybox stat -c '%d:%i' "$overlay") &&
        visible=$(busybox stat -c '%d:%i' "$target") &&
        [ "$origin" = "$visible" ]
}

stock() {
    matches "$vendor/run.sh" 939fa0fc2d31ee7299362becc1ae076cf47ce60d73b4fa65ec6dd2eba3ed832b &&
        matches "$target" 37142beec68773b425865aa7dd889ede513734630d9f43f4658d9b7284b03129 &&
        matches "$vendor/maind" ae53daaf1d1867744017bb6939d7fa2c95f0d76468f8472a273ab041a895642b
}

payload() {
    matches "$overlay" d413315b73c610682ecff973aabd5043f299357d7759cbedc67bf721c0542f64 &&
        matches "$directory/libfkc-mediad.so" b7c63a91dc32be21ff41438ac357089fe99d27f937dbd202f0a73f8a3d06e408 &&
        matches "$directory/fkc-updater" 37f57c45bf35ce622f1478917dab93416924064cb2db6c766871ccbb02c46b10 &&
        [ "$(busybox head -n 1 "$directory/playback.tsv" 2>/dev/null)" = FKC2 ]
}

start() {
    [ -f "$directory/enabled" ] || return 0
    if mounted; then ours; return; fi
    [ ! -L "$target" ] && [ -f "$target" ] && stock && payload || return 1
    busybox mount --bind "$overlay" "$target" || return 1
    if ! busybox mount -o remount,bind,ro "$target"; then
        ours && busybox umount "$target"
        return 1
    fi
}

stop() {
    if ! mounted; then return 0; fi
    ours && busybox umount "$target"
}

case "${1:-}" in
    start)
        if start; then
            if [ -f "$directory/enabled" ] && ours && payload; then
                "$directory/fkc-updater" >> "$directory/updater.log" 2>&1 < /dev/null &
            fi
        else
            printf '%s\n' 'fkc: cannot apply launch.json bind mount' >&2
        fi
        exit 0
        ;;
    stop) stop ;;
    stock) ! mounted && stock ;;
    verify) payload && { ours || { ! mounted && stock; }; } ;;
    status)
        if ours; then
            printf '%s\n' 'fkc: конфигурация подключена'
        elif mounted; then
            printf '%s\n' 'fkc: launch.json уже занят другим монтированием'
        else
            printf '%s\n' 'fkc: подключение конфигурации не активно'
        fi
        if [ -f "$directory/enabled" ]; then
            printf '%s\n' 'fkc: включено на следующую загрузку'
        fi
        ;;
    *) exit 2 ;;
esac
