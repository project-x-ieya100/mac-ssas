# Сторонние компоненты

MIT в корне относится к собственному коду Mac SSAS. Компоненты ниже сохраняют
свои лицензии и уведомления. Тексты скопированы из реально использованного окружения,
не заменены пересказом. Версии отражают сборку **0.1.21**, а не обещание «самых новых» версий.

## Python и прямые зависимости приложения

| Компонент | Версия | Зачем нужен | Лицензия и текст |
| --- | --- | --- | --- |
| [CPython](https://www.python.org/) | 3.12.14 | Встроенный интерпретатор и стандартная библиотека | PSF-2.0 и включённые уведомления: [Python-LICENSE.txt](licenses/Python-LICENSE.txt) |
| [ntlm-auth](https://pypi.org/project/ntlm-auth/1.5.0/) / [исходники](https://github.com/jborean93/ntlm-auth) | 1.5.0 | NTLM-контекст, сообщения, signing/sealing; это готовая реализация, не наша криптография | MIT: [ntlm-auth-LICENSE](licenses/ntlm-auth-LICENSE) |
| [PyCryptodome](https://pypi.org/project/pycryptodome/3.24.1/) / [исходники](https://github.com/Legrandin/pycryptodome) | 3.24.1 | `Crypto.Hash.MD4` для NTLM в Python без доступного MD4 в hashlib | BSD-2-Clause и public domain: [pycryptodome-LICENSE.rst](licenses/pycryptodome-LICENSE.rst) |

Стандартные модули: `socket`, `ssl`, `struct`, `base64`, `hashlib`, `re`,
`xml.etree.ElementTree`, `json`, `http.server`, `urllib`, `threading`, `time`,
`decimal`, `itertools`, `math`, `secrets`, `pathlib`, `os`, `platform`, `sys`,
`argparse`, `contextlib`, `errno`, `fcntl`, `signal`, `subprocess`, `tempfile`,
`uuid`, `html`, `webbrowser`. Они входят в CPython и отдельно не устанавливаются.
Роли стандартных модулей описаны в [архитектуре](docs/ARCHITECTURE.md).
CPython не модифицировался; он включён упаковщиком. Его файл лицензии содержит
также уведомления по включённым сторонним частям стандартной библиотеки.

## Упаковка и сборочное окружение

| Компонент | Версия | Роль | Условия |
| --- | --- | --- | --- |
| [PyInstaller](https://pyinstaller.org/) | 6.22.3 | Frozen helper и включение Python/зависимостей | GPL-2.0-or-later с исключением для созданных пакетов, отдельные файлы Apache-2.0: [COPYING](licenses/pyinstaller-COPYING.txt) |
| [pyinstaller-hooks-contrib](https://github.com/pyinstaller/pyinstaller-hooks-contrib) | 2026.8 | Сборочные hooks; standard hooks GPL-2.0-or-later, runtime hooks Apache-2.0 | [LICENSE](licenses/pyinstaller-hooks-contrib-LICENSE) |
| [altgraph](https://pypi.org/project/altgraph/) | 0.17.5 | Анализ графа импорта при сборке | MIT: [LICENSE](licenses/altgraph-LICENSE) |
| [macholib](https://pypi.org/project/macholib/) | 1.16.4 | Обработка Mach-O при сборке | MIT: [LICENSE](licenses/macholib-LICENSE) |
| [packaging](https://pypi.org/project/packaging/) | 26.3 | Разбор версий и метаданных сборочными инструментами | Apache-2.0 OR BSD-2-Clause: [выбор лицензии](licenses/packaging-LICENSE), [Apache](licenses/packaging-LICENSE.APACHE), [BSD](licenses/packaging-LICENSE.BSD) |
| [setuptools](https://setuptools.pypa.io/) | 84.0.0 | Backend сборки Python-пакета | MIT: [LICENSE](licenses/setuptools-LICENSE) |

Это инструменты сборки; не все они являются зависимостями, импортируемыми при работе приложения.
Их полные исходники не включаются в наш репозиторий. Для повторения окружения есть
`macos/requirements-build-lock.txt` и ссылки выше.

Исключение PyInstaller допускает распространение созданного приложения под
собственной лицензией при соблюдении лицензий его зависимостей. Оно не означает
перелицензирование самого PyInstaller: [официальные условия](https://pyinstaller.org/en/stable/license.html).
Официальные сведения: [Python](https://docs.python.org/3.12/license.html),
[PyCryptodome](https://pycryptodome.readthedocs.io/en/latest/src/license.html).

## Платформа и внешние API

- **Swift / SwiftUI / AppKit / Foundation / Xcode Command Line Tools** — инструменты
  и системные API Apple для нативного приложения. Это не Python-модули проекта;
  SDK и системные фреймворки не включены в исходники и не перелицензируются под MIT.
- **Microsoft Excel / Office.js** — Excel установлен пользователем; Office.js
  загружается с официального CDN `appsforoffice.microsoft.com`. Библиотека не
  скопирована в исходники. Условия Microsoft применяются отдельно.
  [Документация Office Add-ins](https://learn.microsoft.com/en-us/office/dev/add-ins/overview/office-add-ins).
- **Node.js 24.19.0** — запуск JavaScript-тестов при подготовке выпуска; Node и npm
  не включены в `.app`, npm-зависимостей у панели нет. [Node.js](https://nodejs.org/).
- Системные `openssl`, `codesign`, `xcrun` и `ditto` вызываются в macOS; их
  исполняемые файлы не распространяются как собственные компоненты проекта.

## Собственная разработка и ИИ

Автор ieya100 подтвердил происхождение базового `ssas_mdx15.py` как собственного
кода, включая работу с ИИ. Последующая интеграция, панель, жизненный цикл сессии,
сводные, установщик и упаковка разработаны в проекте с помощью OpenAI Codex.
Использование Codex не означает аудит или поддержку продукта OpenAI.
