#!/bin/sh
set -eu

directory=/data/opt/fuckcensor
init_directory=/etc/init.d
hook_hash=3d1438d00e3dd1ca52ac9f550df8a74254919ccb11747b64092e694038155cb5
previous_hook_hash=9996aa137eef41d1dc66f9d3e93d279a0ec70edc33ae429d44cae5b53c79eec0

die() {
    printf 'fkc: %s\n' "$*" >&2
    exit 1
}

matches() {
    checksum=$(busybox sha256sum "$1" 2>/dev/null) || return 1
    [ "${checksum%% *}" = "$2" ]
}

valid_hook() {
    [ ! -L "$1" ] && matches "$1" "$hook_hash"
}

quasar_init() {
    [ -x "$1" ] && busybox awk '
        /^[[:space:]]*#/ { next }
        /\/system\/vendor\/quasar\/(onboot|run)\.sh/ { found=1 }
        END { exit !found }
    ' "$1"
}

choose_hook() {
    if [ "$1" != install ]; then
        for installed in "$init_directory/S96fuckcensor" "$init_directory/S98fuckcensor"; do
            if valid_hook "$installed"; then
                printf '%s\n' "$installed"
                return
            fi
        done
    fi
    if quasar_init "$init_directory/S97quasar"; then
        printf '%s\n' "$init_directory/S96fuckcensor"
    elif quasar_init "$init_directory/S99quasar"; then
        printf '%s\n' "$init_directory/S98fuckcensor"
    else
        return 1
    fi
}

action=${1:-status}
[ "$#" -le 1 ] || die 'использование: fkc-control.sh install|status|enable|disable|restore|update'
case "$action" in
    install|status|enable|disable|restore|update) ;;
    *) die 'использование: fkc-control.sh install|status|enable|disable|restore|update' ;;
esac
if ! hook=$(choose_hook "$action"); then
    if [ "$action" = status ]; then
        printf '%s\n' 'fkc: сценарий автозапуска FuckCensor не установлен'
        exit 0
    fi
    die 'не найден запуск Quasar через S97quasar или S99quasar'
fi
if [ "$action" = status ]; then
    if valid_hook "$hook"; then sh "$hook" status
    else printf '%s\n' 'fkc: сценарий автозапуска FuckCensor не установлен'; fi
    exit 0
fi
[ "$(id -u)" -eq 0 ] || die 'для изменения автозапуска запустите скрипт от root'

if [ "$action" = update ]; then
    valid_hook "$hook" && sh "$hook" verify || die 'сначала установите совместимый пакет'
    exec "$directory/fkc-updater" -once
fi

umask 022
[ ! -L "$directory" ] || die "каталог установки является ссылкой: $directory"
mkdir -p "$directory"
lock=$directory/.fkc-lock
mkdir "$lock" || die 'проверьте, не выполняется ли другая операция FuckCensor'
temporary=
restore_mount=

finish() {
    result=$?
    trap - EXIT HUP INT TERM
    if [ -n "$temporary" ]; then rm -f "$temporary" || result=1; fi
    if [ -n "$restore_mount" ]; then
        sync
        busybox mount -o remount,ro "$restore_mount" || result=1
    fi
    rmdir "$lock" || result=1
    exit "$result"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

write_file() {
    [ ! -L "$2" ] && [ ! -d "$2" ] || die "неожиданный тип файла: $2"
    temporary=$(busybox mktemp "$(dirname "$2")/.fkc.XXXXXX")
    cp "$1" "$temporary"
    chmod "$3" "$temporary"
    busybox mv -f "$temporary" "$2"
    temporary=
}

open_init() {
    # Identify the mount covering init.d, which may be on a separate filesystem.
    record=$(busybox awk -v file="$init_directory" '
        ($2 == "/" || $2 == file || index(file, $2 "/") == 1) && length($2) >= length(best) {
            best=$2; filesystem=$3; options=$4
        }
        END {if (best != "") print best, filesystem, options}
    ' /proc/mounts)
    IFS=' ' read -r mountpoint filesystem options <<MOUNT
$record
MOUNT
    case "$mountpoint" in
        /|/etc|/etc/init.d) ;;
        *) die "неподдерживаемая точка монтирования: $mountpoint" ;;
    esac
    case ",$options," in
        *,ro,*)
            case "$filesystem" in squashfs|erofs) die "для $filesystem нужен существующий сценарий раннего автозапуска" ;; esac
            busybox mount -o remount,rw "$mountpoint" || die "не удалось открыть $mountpoint на запись"
            restore_mount=$mountpoint
            ;;
    esac
}

case "$action" in
    install)
        source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
        source_hook=$source_dir/fkc-boot.sh
        valid_hook "$source_hook" &&
            matches "$source_dir/launch-fkc.json" d413315b73c610682ecff973aabd5043f299357d7759cbedc67bf721c0542f64 &&
            matches "$source_dir/libfkc-mediad.so" b7c63a91dc32be21ff41438ac357089fe99d27f937dbd202f0a73f8a3d06e408 &&
            matches "$source_dir/fkc-updater" 37f57c45bf35ce622f1478917dab93416924064cb2db6c766871ccbb02c46b10 &&
            matches "$source_dir/playback.tsv" 88ce3b8b6db2266e1f6e4f64561b5432a06867d551449db292205fd84a5c6e56 ||
            die 'проверьте целостность пакета'
        for other_hook in "$init_directory/S96fuckcensor" "$init_directory/S98fuckcensor"; do
            if [ "$other_hook" != "$hook" ] &&
                { valid_hook "$other_hook" || matches "$other_hook" "$previous_hook_hash"; }; then
                die "сначала отключите прежний сценарий через restore: $other_hook"
            fi
        done
        if [ -e "$hook" ] || [ -L "$hook" ]; then
            [ ! -L "$hook" ] && { valid_hook "$hook" || matches "$hook" "$previous_hook_hash"; } ||
                die "файл уже занят: $hook"
        fi
        use_stock=no
        if sh "$source_hook" stock; then
            use_stock=yes
        else
            [ -f "$hook" ] && sh "$hook" verify ||
                die 'проверьте прошивку и launch.json. Если ставили версию с изменённым run.sh, сначала выполните её restore'
        fi
        if ! valid_hook "$hook"; then open_init; fi
        if [ "$use_stock" = yes ]; then
            write_file "$source_dir/launch-fkc.json" "$directory/launch-fkc.json" 0644
        fi
        write_file "$source_dir/libfkc-mediad.so" "$directory/libfkc-mediad.so" 0644
        write_file "$source_dir/fkc-updater" "$directory/fkc-updater" 0755
        if [ ! -e "$directory/playback.tsv" ]; then
            write_file "$source_dir/playback.tsv" "$directory/playback.tsv" 0644
        fi
        sh "$source_hook" verify || die 'установленные файлы не прошли проверку'
        if ! valid_hook "$hook"; then write_file "$source_hook" "$hook" 0755; fi
        write_file "$source_dir/fkc-control.sh" "$directory/fkc-control.sh" 0755
        touch "$directory/enabled"
        sync
        printf 'fkc: установлен %s\n' "$hook"
        sh "$hook" status
        ;;
    enable)
        valid_hook "$hook" && sh "$hook" verify || die 'сначала установите совместимый пакет'
        touch "$directory/enabled"
        sync
        sh "$hook" status
        ;;
    disable|restore)
        rm -f "$directory/enabled"
        if valid_hook "$hook"; then
            if ! sh "$hook" stop; then
                die 'не удалось снять монтирование. Автозапуск выключен на следующую загрузку'
            fi
            if [ "$action" = restore ]; then
                open_init
                rm "$hook"
            fi
        elif [ -e "$hook" ] || [ -L "$hook" ]; then
            die "файл изменён: $hook"
        fi
        sync
        printf '%s\n' 'fkc: автозапуск выключен'
        ;;
esac
