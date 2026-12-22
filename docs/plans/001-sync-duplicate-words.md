# Plan 001 — Повідомлення про дублікати слів після синхронізації
Status: approved · Date: 2026-12-22 · Mode: single-agent · Branch: feat/sdd-plugin
Spec: SPEC-2026-12-22-sync-duplicate-words · Path: [docs/specs/2026-12-22-sync-duplicate-words.md](../specs/2026-12-22-sync-duplicate-words.md) · Spec status at planning: approved (2026-12-22)

## 1. Goal
Після успішної синхронізації бот дописує в кінець повідомлення слова, які повторюються в таблиці: кожне один раз, не
більше 10, далі «і ще N». Без дублікатів повідомлення не змінюється. Правило «діє останній рядок» лишається.

## 2. Acceptance criteria (from the spec)
- **AC-1** Є повторюване слово → список у кінці повідомлення, звичайним текстом
- **AC-2** Заголовок, порожній рядок, «• слово», нижній регістр, порядок першої появи
- **AC-3** Понад 10 слів → перші 10 і рядок «і ще N»
- **AC-4** Немає повторів → повідомлення посимвольно як зараз
- **AC-5** Зберігаються переклад і транскрипція останнього врахованого рядка
- **AC-6** Слово понад 50 символів → перші 50 і «…»; повідомлення до 4096 символів
- **AC-7** Помилка Google Sheets або БД → повідомлення про помилку як зараз, без списку
- **NFR-1** Без міграцій і змін у залежностях
- **U-1** Текст колонки B → AC-1, AC-6

Контрактів (C) у специфікації немає.

## 3. Out of scope
Non-goals специфікації: правило вибору рядка, номери рядків і переклади дублікатів, збереження списку в БД, «📝 Оновлення»,
«ℹ️ Допомога». Усі AC входять у цей план.

## 4. Context
- `src/telegram/services/sync.service.ts:46-54` — рядки складаються в `Map` за ключем `toLowerCase().trim()`; повторний
  `set` замінює значення, але ключ лишається на місці першої появи.
- `src/telegram/services/sync.service.ts:5-10` — `SyncResult`; `:111-116` — єдине місце, де він створюється.
- `src/telegram/telegram.service.ts:645-653` — `formatSyncResult`; викликається лише з `syncWithStatus` (`:656-683`).
- `syncWithStatus` спільний для трьох місць: кнопка (`src/telegram/telegram.service.ts:132`), зміна таблиці (`:1006`), новий
  словник (`:1039`). Префікси двох останніх — `:1010` і `:1043-1044`.
- `src/telegram/telegram.service.ts:665-670` — `editMessageText` без `parse_mode`, тобто звичайний текст. Помилка
  відправлення йде в той самий `catch`, що й помилка синхронізації (`:672`).
- `src/google-sheets/google-sheets.service.ts:54-66` — заголовок, порожня колонка B і маркер у F відсіюються до `SyncService`.
- `package.json:68-84` — jest шукає `*.spec.ts` у `src/`, перетворює через ts-jest. Тестів у репозиторії ще немає.
- `tsconfig.build.json:3` — `*spec.ts` не потрапляють у збірку.
- `package.json:15` — `lint` запускається з `--fix`, а `.eslintrc.js:10` посилається на конфіг без префікса `plugin:`, якого
  немає в `node_modules`. Лінт не є перевіркою цього плану.
- INSIGHTS, CLAUDE.md, AGENTS.md, документів про архітектуру: у репозиторії немає. Research: не було потреби.

## 5. Architecture fit
| Package | Module / folder | Onion ring or client layer | Change |
|---------|-----------------|----------------------------|--------|
| . | `src/telegram/services/sync.service.ts` | application | збирає повторювані слова й повертає їх у `SyncResult` |
| . | `src/telegram/telegram.service.ts` | transport | показує список у повідомленні |

Кільця визначено за кодом, бо документа про архітектуру немає. `SyncService` звертається до Prisma напряму — так влаштований
проєкт, план цього не чіпає. Нових імпортів, модулів і портів немає.

## 6. Contracts & data
Внутрішній тип, `src/telegram/services/sync.service.ts`:

```text
SyncResult { added: number; updated: number; removed: number; total: number; duplicates: string[] }
```

`duplicates` — усі повторювані слова (не лише 10): ключі в нижньому регістрі без пробілів по краях, кожне один раз, у порядку
першої появи; порожній масив, якщо повторів немає. Обмеження 10 і 50 — справа показу, вони в `TelegramService`.
Схема БД, API і залежності не змінюються.

## 7. Data flow
n/a — один процес, нових викликів немає.

## 8. Tasks
#### T1 — Зібрати повторювані слова і показати їх після синхронізації
- **Surface:** . (backend) · **AC:** AC-1, AC-2, AC-3, AC-4, AC-5, AC-6, AC-7, NFR-1, U-1
- **Owns:** `src/telegram/services/sync.service.ts`, `src/telegram/telegram.service.ts`
- **Depends on:** —
- **Skills:** engineering-standards:onion-architecture, engineering-standards:security
- **INSIGHTS:** —
- **Steps:**
  1. `sync.service.ts`: додати в `SyncResult` поле `duplicates: string[]` з коротким коментарем українською (§6).
  2. `sync.service.ts`, цикл по `sheetRows`: перед записом у `sheetMap` запам'ятати ключ, якщо він там уже є. Сам запис не
     змінювати — діє останній рядок (AC-5).
  3. `sync.service.ts`: скласти `duplicates`, пройшовши ключі `sheetMap` по порядку й залишивши запам'ятовані. Не складати
     список у порядку виявлення повтору: для прикладу з AC-2 він дав би `hello, take off` замість `take off, hello`.
  4. `sync.service.ts`: повернути `duplicates` у `result`. Рядок логу не змінювати — слова користувача в лог не пишемо.
  5. `telegram.service.ts`: поруч із `MAX_DICTIONARIES` додати константи 10 (скільки слів показувати) і 50 (довжина слова).
  6. `telegram.service.ts`: поруч із `formatSyncResult` додати приватний метод `formatDuplicates(words: string[]): string`.
     Порожній масив → порожній рядок. Інакше: порожній рядок, `⚠️ Повторюються в таблиці:`, до 10 рядків `• слово`; якщо слів
     більше ніж 10 — ще рядок `і ще N`, де N = усього − 10. Без переносу рядка в кінці.
  7. Там само: слово, довше за 50 символів, → перші 50 і `…`; рівно 50 — без змін. Рахувати й різати за кодовими точками
     Unicode, а не за `length`/`slice` рядка: розрізаний навпіл емодзі Telegram може відхилити, і успішна синхронізація
     покажеться як помилка (AC-6).
  8. `formatSyncResult`: дописати результат `formatDuplicates(r.duplicates)` після рядка «📊 Всього…». Наявний текст, виклик
     `editMessageText` (без `parse_mode`) і гілку `catch` не змінювати.
- **Acceptance:**
  - [ ] Змінено лише два файли з Owns; `src/telegram/changelog.ts` без змін.
  - [ ] Для порожнього `duplicates` `formatSyncResult` повертає той самий текст, що й до зміни.
  - [ ] `SyncResult.duplicates` обов'язкове; перевірка типів не має нових помилок.
  - [ ] У виклику `editMessageText` немає `parse_mode`; гілка `catch` не згадує дублікати.
- **Verify:** `git diff --name-only HEAD -- src` (рівно два файли з Owns)

## 9. Verification
- `npx tsc --noEmit` — 0 errors; чи є старі помилки, невідомо: під час планування команду не запускали
- `npm test` — усі тести проходять (файл із §10); без нього jest завершується помилкою «No tests found»
- `git diff --exit-code master -- prisma package.json package-lock.json` — NFR-1, prints nothing
- `git status --porcelain -- prisma package.json package-lock.json` — NFR-1, prints nothing (ловить і нові файли міграцій, ще не додані в git)
- manual (stack): у таблиці повторити слово, натиснути «🔄 Синхронізувати», побачити список; прибрати повтор, синхронізувати ще раз — списку немає. Локально лише з окремим тестовим `API_KEY`, бо другий бот із бойовим токеном заважатиме першому — `npm run start:dev`

## 10. Handoff
- test-writer: один новий файл src/telegram/sync-duplicates.spec.ts, без мережі й БД. Стенд: справжні `GoogleSheetsService`, `SyncService` і `TelegramService`, створені через `new`; `jest.mock('googleapis')` віддає рядки B:F разом із заголовком; Prisma, конфіг та решта сервісів — прості об'єкти з `jest.fn()`. Telegram підміняє `jest.spyOn(Telegram.prototype, 'callApi')`: для `sendMessage` повертає `message_id`. `onModuleInit` не викликати, `botInfo` бота задати вручну. Три місця проходити через `handleUpdate` бота: (а) текст «🔄 Синхронізувати»; (б) callback `dict_url_<id>`, потім текст із посиланням; (в) callback `dict_nn_en_uk`, потім текст із посиланням. Перевіряти текст останнього `editMessageText`: у (в) callback теж редагує повідомлення. Імпорти статичні, на початку файлу. Очікувані тексти писати літералами, а не через методи сервісу
- test-writer: **H1** → AC-1, U-1 — unit — для кожного з трьох місць рядки `Hello` і ` hello ` дають незмінені лічильники, а після них список зі словом hello; `*a_b*` у двох рядках показано тими самими символами; у виклику немає `parse_mode`; повністю однакові рядки теж повтор (EC-3); повторна синхронізація без змін знову показує список (EC-5)
- test-writer: **H2** → AC-2 — unit — `Take off`, `Hello`, `cat`, `hello`, ` HELLO `, `take off` дають після лічильників рівно: порожній рядок, `⚠️ Повторюються в таблиці:`, `• take off`, `• hello`
- test-writer: **H3** → AC-3 — unit — 10 повторюваних слів: 10 елементів без «і ще»; 11: 10 і «і ще 1»; 25: 10 і «і ще 15» (EC-2)
- test-writer: **H4** → AC-4 — unit — повний текст для кожного з трьох місць дорівнює літералу зі старого коду (§4); те саме для cat у двох рядках, один із маркером у F (EC-1), для `take off` і `take  off` (EC-4), для порожньої таблиці й самого заголовка (EC-6)
- test-writer: **H5** → AC-5 — unit — `cat/кіт` і `Cat/кішка` з різними транскрипціями: у БД записано одне cat із «кішка» і транскрипцією останнього рядка, «Всього» = 1
- test-writer: **H6** → AC-6, U-1 — unit — 50 символів показано повністю; 51 — перші 50 і «…»; 51 емодзі — 50 цілих і «…»; 11 різних слів по 1000 символів: текст до 4096, є «✅ Синхронізація завершена», 10 елементів і «і ще 1» (EC-7)
- test-writer: **H7** → AC-7 — unit — у таблиці є повтор; помилка читання таблиці й помилка запису в БД дають той самий текст «❌ Помилка синхронізації», що й зараз, без списку
- test-writer: **H8** → NFR-1 — check — команди git із §9
- architecture-reviewer: межа «сервіс збирає — `TelegramService` показує»; U-1: текст із таблиці йде в повідомлення без розмітки й з обмеженою довжиною
- plan-verifier: специфікація (шлях у заголовку), §2 і §13

## 11. Risks & mitigations
- **Перші тести в репозиторії.** Версії jest, ts-jest і TypeScript сумісні за `package.json` пакетів, але запуск не
  перевірено. Якщо `npm test` впаде через налаштування, а не через код, — зупинитися й повідомити, залежностей не додавати.
- **Повільний перший запуск тестів:** ts-jest перевіряє типи `googleapis`. Статичні імпорти не входять у тайм-аут тесту.
- **Node у терміналі.** `node.exe` і `npm.cmd` є в `C:\Program Files\nodejs`; помилку в Git Bash дає `fnm env` у `.bashrc`.
  Команди §9 розраховані на PowerShell; що `node` є в PATH, не перевірено — спершу виконати `node -v`.
- **Перенос рядка всередині клітинки B.** Таке слово займе в списку кілька рядків: специфікація цього не описує, показуємо
  символи як є (AC-1).

## 12. Decisions and recommendations
- **Decisions:**
  - 2026-12-22 — Q: режим виконання? → A: «Режим single-agent: фіча маленька» → T1
  - 2026-12-22 — Q: що робити з планом? → A: «План покажи мені й поки не виконуй» → план лишається draft до затвердження
- **Рекомендації планувальника:** одна задача замість двох, бо зміна невелика й окремо її частини нічого не дають користувачу;
  «символ» в AC-6 — кодова точка Unicode, для звичайних слів різниці немає.
- **Back to spec-creator:** none

## 13. Traceability
| ID | Tasks | Tests / checks | Commit |
|----|-------|----------------|--------|
| AC-1 | T1 | H1 (unit); manual (stack) | — |
| AC-2 | T1 | H2 (unit) | — |
| AC-3 | T1 | H3 (unit) | — |
| AC-4 | T1 | H4 (unit); manual (stack) | — |
| AC-5 | T1 | H5 (unit) | — |
| AC-6 | T1 | H6 (unit) | — |
| AC-7 | T1 | H7 (unit) | — |
| NFR-1 | T1 | H8 (check, §9) | — |
| U-1 | T1 | H1, H6 (via AC-1, AC-6) | — |
