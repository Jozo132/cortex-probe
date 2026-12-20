#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
revision=ea8b51574c3a09bee56667cc07f9f6cfd9f1f204
output="$root/build-deps/minichlink"
mkdir -p "$output"
work=$(mktemp -d "$output/.build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

source=${MINICHLINK_SOURCE:-"$work/ch32fun"}
if [[ -z ${MINICHLINK_SOURCE:-} ]]; then
    git init -q "$source"
    git -C "$source" fetch --depth=1 https://github.com/cnlohr/ch32fun.git "$revision"
fi

mkdir "$work/src"
git -C "$source" archive "$revision" LICENSE ch32fun minichlink | tar -xf - -C "$work/src"
patch -d "$work/src" --batch --fuzz=0 -p1 < "$root/scripts/patches/minichlink-gdb-detach.patch"
"${CC:-cc}" -std=gnu11 -I"$work/src/minichlink" "$root/tests/test_minichlink_detach.c" -o "$work/test-detach"
"$work/test-detach"
make -C "$work/src/minichlink" "$@" minichlink
mv -f -- "$work/src/LICENSE" "$output/LICENSE"
mv -f -- "$work/src/minichlink/minichlink" "$output/minichlink"
printf 'Installed %s\n' "$output/minichlink"
