#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${ZIG:=zig}"
exec "$ZIG" cc -target arm-linux-gnueabihf.2.17 -mcpu=baseline-neon -mfpu=vfpv3-d16 -mthumb -Wall -Wextra -Werror \
    -O2 -pthread -fPIC -fvisibility=hidden -shared -Wl,-z,now,-z,relro,-z,noexecstack,-S -o libfkc-mediad.so mediad.c
