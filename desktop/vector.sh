#!/bin/sh
#
# Compile desktop/vector.dll: pgvector for the Windows Postgres, for any 64-bit processor.
#
#   docker run --rm -v "<this folder>:/desktop" debian:trixie-slim sh /desktop/vector.sh
#
# The Postgres that postgres.mjs downloads comes with a pgvector compiled for the processor it
# was built on, which is pgvector's default. On one without AVX2, such as the Celerons and
# Pentiums in cheap laptops, creating the extension is an illegal instruction: Postgres goes
# down, and Arlo never starts. Here OPTFLAGS is what it should be, nothing, and pgvector still
# uses the newer instructions where it asks the processor first.
#
# The result is committed, because somebody running `npm start` on Windows has no compiler.
# Only needed again when WINDOWS_PG in postgres.mjs changes, after downloading the new one.
set -eu

PGVECTOR=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c # v0.8.6, as in postgres.sh
PGSQL=/desktop/build/pgsql
CC=x86_64-w64-mingw32ucrt-gcc

apt-get update -qq
apt-get install -y -qq --no-install-recommends git ca-certificates gcc-mingw-w64-ucrt64 >/dev/null

git init -q /pgvector
cd /pgvector
git fetch -q --depth 1 https://github.com/pgvector/pgvector "$PGVECTOR"
git checkout -q FETCH_HEAD

# Postgres's own flags and then pgvector's, each from its makefile. The date is left out of the
# file, so that the same source gives the same bytes.
$CC -shared -o vector.dll src/*.c \
  -I"$PGSQL/include/server/port/win32" -I"$PGSQL/include/server" -I"$PGSQL/include" \
  -O2 -fno-strict-aliasing -fwrapv -fexcess-precision=standard \
  -ftree-vectorize -fassociative-math -fno-signed-zeros -fno-trapping-math \
  -L"$PGSQL/lib" -lpostgres -lm -static-libgcc -Wl,--disable-auto-import -Wl,--no-insert-timestamp

# Only the functions named for an instruction set may use one: those are called after asking.
x86_64-w64-mingw32ucrt-objdump -d --no-show-raw-insn vector.dll |
  awk '/>:$/ { name = $2 } name !~ /F16c|Avx/ && /%[yz]mm|\tv[a-z]/ { print name, $0; bad = 1 } END { exit bad }'

x86_64-w64-mingw32ucrt-strip -o /desktop/vector.dll vector.dll
