# Исходники, тесты и сборка

## Окружение

Для исходников нужен Python 3.10+. Выпущенная `.app` собрана на **CPython 3.12.14**,
для повторения сборки нужен Python arm64 с deployment target не выше macOS 13.
Новый Homebrew Python может требовать более новую macOS; build.py проверяет этот параметр.
Нативная сборка требует Apple Silicon и Xcode Command Line Tools. `xcode-select --install`
запускается пользователем, если инструменты ещё не установлены.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -e .
```

Рабочие реквизиты не входят в репозиторий. Не встраивайте их в исходники.
Прямые зависимости зафиксированы в pyproject.toml. Стандартные модули отдельно через pip не устанавливаются.

## Разработка интерфейса без SSAS

```sh
PYTHONPATH=src .venv/bin/python -B -m mac_ssas.server --http-demo --open-browser
```

Демо использует синтетические данные на `http://localhost:18784`; рабочий вход
там отключён. В готовой `.app` демо не предлагается. Для обычного использования
поставьте `.app`, а не запускайте `.command` из папки разработки.

Для запуска собственного HTTPS-сервиса используйте пару localhost-сертификата
и ключа, которым доверяет тестовый Mac:

```sh
PYTHONPATH=src .venv/bin/python -B -m mac_ssas.server \
  --cert /path/to/localhost.crt --key /path/to/localhost.key
```

Это пример путей, не готовые файлы. Не коммитьте сертификаты и ключи.
`Start Excel.command` и `Start Demo.command` сохранены как исторические средства
разработки; `.app` использует собственный helper, профиль и генерацию сертификата.

## Тесты

Node нужен только для JavaScript-тестов, npm-пакеты не требуются. Для подготовки
этого выпуска использовался Node 24.19.0 и Python 3.12.14.

```sh
PYTHONPATH=src .venv/bin/python -B -m unittest discover -s tests
node --test tests/*.cjs
```

На macOS один Python-тест компилирует Swift-проверку установщика; нужны Command
Line Tools. На Linux он пропускается. Сетевые тесты поднимают только временные
loopback-серверы и не используют реальный SSAS. Результат рабочей версии —
99 Python и 101 Node тест. Отдельная ручная проверка своего куба всё равно нужна.

В `.github/workflows/checks.yml` подготовлен **ручной** workflow_dispatch.
Он не запускается автоматически после каждого push. Проверки Linux не включают
нативный установщик и не заменяют проверку macOS/Excel.

## Собрать `.app`

```sh
python3.12 -m venv .build-env
.build-env/bin/python -m pip install -r macos/requirements-build-lock.txt
.build-env/bin/python macos/build.py --work build/macos --output dist
.build-env/bin/python macos/smoke_test.py "dist/Mac SSAS.app" --work build/smoke
.build-env/bin/python scripts/package_release.py --app "dist/Mac SSAS.app" --output dist/release
```

Последний шаг добавляет к ZIP приложения документацию и уведомления, создаёт
ZIP исходников, manifest и SHA256SUMS. Релизные ZIP и `.app` не коммитятся в Git;
их следует прикладывать к GitHub Release. Тексты лицензий находятся в `licenses/`.

Для целевого Mac потребуется вручную доверить его собственный localhost-сертификат.
Без `MAC_SSAS_SIGN_IDENTITY` сборщик использует ad-hoc подпись. Автоматической
нотариализации и получения Developer ID здесь нет. Даже с указанной подписью
проверка Hardened Runtime, entitlements и нотариализация — отдельная задача.

## Проверка соответствия и секретов

`docs/SOURCE_PROVENANCE.json` фиксирует хеши исполняемого кода, перенесённого из
рабочей 0.1.21. `scripts/audit_release.py` проверяет отсутствие приватных файлов,
локальные ссылки Markdown, контрольные суммы и соответствие выбранной версии.
Полный аудит безопасности это не заменяет. Профиль, рабочие книги, дампы NTLM
и ответы реального SSAS не добавляются ни в историю Git, ни в релиз.
