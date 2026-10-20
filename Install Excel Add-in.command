#!/bin/zsh
set -eu
cd "$(dirname "$0")"

addin_folder="$HOME/Library/Containers/com.microsoft.Excel/Data/Documents/wef"
addin_manifest="$addin_folder/mac-ssas.xml"
source_manifest="$PWD/addin/manifest.xml"
local_certificate="$PWD/.runtime/localhost.crt"

if [[ ! -f "$source_manifest" ]]; then
  print "Не найден addin/manifest.xml. Запусти этот файл из папки прототипа."
  read -r "?Нажми Enter, чтобы закрыть окно."
  exit 1
fi
if [[ ! -f "$local_certificate" ]]; then
  print "Сначала запусти Start Excel.command — он создаст локальный сертификат."
  read -r "?Нажми Enter, чтобы закрыть окно."
  exit 1
fi

if ! mkdir -p "$addin_folder"; then
  print "macOS не разрешила создать папку надстройки."
  print "Через Finder → Cmd+Shift+G открой:"
  print "$HOME/Library/Containers/com.microsoft.Excel/Data/Documents"
  print "Создай папку wef и скопируй туда addin/manifest.xml из папки прототипа."
  read -r "?Нажми Enter, чтобы закрыть окно."
  exit 1
fi

if [[ -f "$addin_manifest" ]] && ! /usr/bin/grep -q 'f392f180-dd50-4b57-8506-e9b98c595932' "$addin_manifest"; then
  print "Файл mac-ssas.xml уже занят другой надстройкой; он не изменён."
  read -r "?Нажми Enter, чтобы закрыть окно."
  exit 1
fi
if ! cp "$source_manifest" "$addin_manifest"; then
  print "Не удалось скопировать manifest. Проверь разрешение macOS на доступ Terminal к папке Excel."
  read -r "?Нажми Enter, чтобы закрыть окно."
  exit 1
fi
if ! cmp -s "$source_manifest" "$addin_manifest"; then
  print "Проверка установленного manifest не прошла."
  read -r "?Нажми Enter, чтобы закрыть окно."
  exit 1
fi

print "Надстройка Mac SSAS установлена: $addin_manifest"
print "Открывается локальный сертификат localhost в Связке ключей."
open -a "Keychain Access" "$local_certificate" || open "$local_certificate"
print ""
print "В Связке ключей добавь сертификат в связку Вход (login)."
print "Открой localhost → Доверие → Secure Sockets Layer (SSL) → Всегда доверять."
print "Закрой окно сертификата и подтверди изменение, если macOS запросит пароль."
print ""
print "Сохрани открытые книги и перезапусти Excel."
print "Открой пустую книгу → Главная → Надстройки → Mac SSAS."
print "В некоторых версиях этот пункт находится в Вставка → Надстройки."
print "Окно Start Excel.command должно оставаться открытым."
read -r "?Нажми Enter, чтобы закрыть только это окно установки."
