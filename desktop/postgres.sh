#!/bin/sh
#
# Compile Postgres with pgvector into the folder given, for the Mac app, and for `npm start` on
# a Mac or Linux. postgres.mjs runs it.
#
#   sh desktop/postgres.sh <folder>
#
# From source because of what is published ready-made: Postgres's own Mac builds have no
# pgvector, and the builds that do have it are compiled for the newest macOS and stop on
# anything older with `Symbol not found: _strchrnul`. Electron runs on macOS 13, so this does
# as well. It needs a compiler and a few minutes, once.
set -eu

# Asked of xcode-select on a Mac, where cc is there either way and only offers to install itself.
if [ "$(uname)" = Darwin ]; then
  xcode-select -p >/dev/null 2>&1 || { echo "This needs Apple's command line tools. Run: xcode-select --install" >&2; exit 1; }
else
  for tool in cc make perl bison flex curl git bzip2 shasum; do
    command -v "$tool" >/dev/null || { echo "This needs $tool. On Debian or Ubuntu: sudo apt install build-essential bison flex curl git bzip2" >&2; exit 1; }
  done
fi

# Stay on 18. A database is only readable by the major version that wrote it, so a newer one
# here would leave every installed copy unable to open its own data.
PG=18.7
PG_SHA256=441dfae4280cae3e0425e5f876f80559fb0731c140f1aae22b3e5a54d0411bfd
PGVECTOR=8ee86c96f0fd72390f890aa8a336fda6d3ab4c6c # v0.8.6

# Built in a temporary folder and copied out: Postgres's makefiles cannot cope with a space
# in the path, and a checkout may well have one. The folder has to be called pgsql, or the
# install is laid out differently.
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DIR="$WORK/pgsql"

export MACOSX_DEPLOYMENT_TARGET=13.0
# Look for libpq beside the program and not in the folder above, which is about to be deleted.
# On a Mac install_name_tool does the same, further down.
[ "$(uname)" = Darwin ] || export LDFLAGS_EX="-Wl,-rpath,'\$\$ORIGIN/../lib'"
JOBS=$(getconf _NPROCESSORS_ONLN)

cd "$WORK"
curl -fsSLO "https://ftp.postgresql.org/pub/source/v$PG/postgresql-$PG.tar.bz2"
echo "$PG_SHA256  postgresql-$PG.tar.bz2" | shasum -a 256 -c -
tar -xjf "postgresql-$PG.tar.bz2"
cd "postgresql-$PG"
./configure --quiet --prefix="$DIR" --without-icu --without-readline --without-zlib
make -s -j "$JOBS" install
make -s -C contrib/pg_trgm install

# A commit rather than a tag, so what is fetched cannot change. OPTFLAGS is emptied because
# it defaults to this machine's own processor, and the app has to run on other people's.
git init -q "$WORK/pgvector"
cd "$WORK/pgvector"
git fetch -q --depth 1 https://github.com/pgvector/pgvector "$PGVECTOR"
git checkout -q FETCH_HEAD
make -s -j "$JOBS" OPTFLAGS= PG_CONFIG="$DIR/bin/pg_config" install

if [ "$(uname)" = Darwin ]; then
  # These two load libpq from the folder it was built in, which no other Mac has.
  for tool in initdb pg_ctl; do
    install_name_tool -change "$DIR/lib/libpq.5.dylib" @loader_path/../lib/libpq.5.dylib "$DIR/bin/$tool"
    codesign --force --sign - "$DIR/bin/$tool"
  done
  # A weak symbol is one the oldest macOS we claim to support does not have.
  if nm -mu "$DIR/bin/postgres" | grep 'weak external'; then
    echo "Postgres uses the functions above, which macOS $MACOSX_DEPLOYMENT_TARGET does not have." >&2
    exit 1
  fi
fi

cp -R "$DIR" "$1"
