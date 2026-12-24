#!/usr/bin/env bash
# make-kit.sh <packed new installer.tgz> <folder>: everything that the try on a real Windows needs, in one folder. Nothing is installed on that computer.
# Fixed versions from their own makers: Node, Codex, Python with one package for a real terminal window, and the released installer 0.8.0 or 0.7.8.
set -euo pipefail
new=$(realpath "$1"); K=$2; D=$(cd "$(dirname "$0")" && pwd); arch=${KIT_ARCH:-x64}; mkdir -p "$K"; K=$(realpath "$K"); t=$(mktemp -d)
node=24.22.2; codex=0.180.0; python=3.13.5; earlier=${KIT_EARLIER:-0.7.8}; [ "$arch" = x64 ] && py=amd64 || py=arm64
cd "$t"
curl -fsSLO "https://nodejs.org/dist/v$node/node-v$node-win-$arch.zip"; curl -fsSL "https://nodejs.org/dist/v$node/SHASUMS256.txt" | grep " node-v$node-win-$arch.zip\$" | sha256sum -c -
unzip -q -j "node-v$node-win-$arch.zip" "node-v$node-win-$arch/node.exe" "node-v$node-win-$arch/LICENSE" -d "$K/node"
npm pack --silent "@openai/codex@$codex" "@openai/codex@$codex-win32-$arch" "@cairn-ink/memory@$earlier" >/dev/null
# As npm install -g leaves it: codex.cmd beside node_modules.
mkdir -p "$K/npm/node_modules/@openai/codex" "$K/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-$arch"
tar -xzf "openai-codex-$codex.tgz" -C "$K/npm/node_modules/@openai/codex" --strip-components=1
tar -xzf "openai-codex-$codex-win32-$arch.tgz" -C "$K/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-$arch" --strip-components=1
printf '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%%dp0%%\\node.exe" (\r\n  SET "_prog=%%dp0%%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%%PATHEXT:;.JS;=;%%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %%COMSPEC%% & "%%_prog%%"  "%%dp0%%\\node_modules\\@openai\\codex\\bin\\codex.js" %%*\r\n' > "$K/npm/codex.cmd"
curl -fsSLO "https://www.python.org/ftp/python/$python/python-$python-embed-$py.zip"; unzip -q "python-$python-embed-$py.zip" -d "$K/python"
python3 -m pip download -q pywinpty==2.0.15 --no-deps --only-binary=:all: --platform "win_$py" --python-version 3.13 -d . && unzip -q pywinpty-*.whl -d "$K/python"
cp "$new" "$K/new.tgz"; cp "cairn-ink-memory-$earlier.tgz" "$K/old.tgz"; mkdir -p "$K/scripts"; cp "$D"/../e2e/{run.mjs,servers.mjs,term.py,show.cmd,debug-entry.mjs} "$K/scripts/" 2>/dev/null || cp "$D"/{run.mjs,servers.mjs,term.py,show.cmd,debug-entry.mjs} "$K/scripts/"
cp "$D/try.ps1" "$K/"; (cd "$K" && find . -type f ! -name SUMS.txt -print0 | sort -z | xargs -0 sha256sum > SUMS.txt); find "$t" -mindepth 1 -delete; rmdir "$t"
du -sh "$K" | cut -f1; wc -l < "$K/SUMS.txt"
