#!/bin/zsh
set -eu
cd "$(dirname "$0")"
if [[ -x .venv/bin/python ]]; then
  runtime_python="$PWD/.venv/bin/python"
elif [[ -x "$HOME/ssas-venv/bin/python" ]]; then
  runtime_python="$HOME/ssas-venv/bin/python"
else
  python3 -m venv .venv
  .venv/bin/python -m pip install 'ntlm-auth==1.5.0' 'pycryptodome==3.24.1'
  runtime_python="$PWD/.venv/bin/python"
fi
export PYTHONPATH="$PWD/src"
print "Демонстрация откроется в браузере. Для остановки сервера нажми Ctrl+C в этом окне."
exec "$runtime_python" -B -m mac_ssas.server --http-demo --port 18784 --open-browser
