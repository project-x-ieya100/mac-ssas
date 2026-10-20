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
mkdir -p .runtime
if [[ ! -f .runtime/localhost.crt || ! -f .runtime/localhost.key ]]; then
  umask 077
  openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 90 \
    -keyout .runtime/localhost.key -out .runtime/localhost.crt \
    -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'
fi
export PYTHONPATH="$PWD/src"
print "HTTPS: https://localhost:18785"
print "Подключение надстройки и доверие сертификату описаны в README.md."
exec "$runtime_python" -B -m mac_ssas.server --port 18785 --cert .runtime/localhost.crt --key .runtime/localhost.key
