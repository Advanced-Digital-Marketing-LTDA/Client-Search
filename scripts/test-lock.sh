#!/bin/sh
# What the test-lock GitHub jobs run on an ubuntu-24.04 runner: `setup` with a network, then `test` or `mutation`
# with none. Each job runs its database itself, because a server started outside is not reachable from inside.
set -eu

version=$(cat .node-version)
node="$HOME/node-v$version-linux-x64"
PATH="$node/bin:$PATH"

database() {
  data=$(mktemp -d)
  bin=$(pg_config --bindir)
  trap '"$bin/pg_ctl" --pgdata="$data" --mode=immediate --wait stop' EXIT
  echo postgres > "$data.password"
  "$bin/initdb" --pgdata="$data" --username=postgres --auth=scram-sha-256 --pwfile="$data.password"
  "$bin/pg_ctl" --pgdata="$data" --log="$data.log" --options="-k $data -h 127.0.0.1 -p 5432" --wait start || { cat "$data.log"; exit 1; }
  export TEST_DATABASE_SETUP_URL='postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable'
}

case "${1:-}" in
  setup)
    archive="node-v$version-linux-x64.tar.xz"
    download=$(mktemp -d)
    cd "$download"
    curl --fail --silent --show-error --remote-name "https://nodejs.org/dist/v$version/$archive"
    curl --fail --silent --show-error --remote-name "https://nodejs.org/dist/v$version/SHASUMS256.txt"
    grep " $archive\$" SHASUMS256.txt | sha256sum --check
    rm -rf "$node"
    tar -xJf "$archive" -C "$HOME"
    cd "$OLDPWD"
    npm install --global npm@11.9.0 --ignore-scripts
    npm ci --ignore-scripts --no-audit --no-fund
    npx --no-install playwright install --only-shell chromium
    npx --no-install svelte-kit sync
    ;;
  test)
    database
    "$node/bin/node" node_modules/vitest/vitest.mjs run --reporter=default --reporter=junit --outputFile.junit=reports/junit/vitest.xml
    ;;
  mutation)
    database
    "$node/bin/node" scripts/mutate-changed.mjs "$TEST_LOCK_BASE"
    ;;
  *)
    echo "Usage: sh scripts/test-lock.sh setup|test|mutation" >&2
    exit 2
    ;;
esac
