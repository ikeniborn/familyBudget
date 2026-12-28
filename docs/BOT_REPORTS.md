# Telegram budget reports

## Private commands

Use /start to sign in. The shared HTTP client sends the user's bearer token and strips cookies from bearer requests.
Paths below are relative to /api/v1. Use the same calendar timezone on the bot and backend.

| Command | API | Result |
| --- | --- | --- |
| /report | GET /analytics/telegram-report without dates | The backend HTML for the last completed Monday–Sunday week. |
| /summary | GET /analytics/telegram-report with week_start and week_end | Actual income and expenses, prorated plans and up to five leading expense categories for today or the current week, month or year. |
| /balance | GET /analytics/telegram-report without dates | Active account balances at as_of, including transfers. The total includes accounts omitted for length. |
| /today | GET /facts/summary and GET /facts with record_type=fact for the same day | Full totals plus a bounded list of income and expense entries. |
| /settings | GET /users/me and PATCH /users/me/notification-preferences?enable_telegram=true or false | Both responses include enable_telegram_notifications and enable_push_notifications as booleans. A Telegram-only update preserves web push. |

The summary uses the API's week fields for the selected inclusive interval.
The server groups historical categories by ID, including archived categories.
The top categories show spending, not individual category plans.
The backend excludes transfers and plans from actual income and expense totals.
The transaction list omits debit and credit rows. It displays the first page (up to 1,000 records) within the Telegram limit.
The facts list API does not expose transfer IDs. Legacy transfers mislabeled as income or expense cannot be identified in that list.
The bot escapes dynamic labels and preserves complete rows and totals within 4,096 characters.

## Calendar example

For December 28 through January 3, a December plan of 62,000 and a January plan of 93,000 give
62,000 × 4/31 + 93,000 × 3/31 = 17,000 rubles.
The January month-to-date target is 9,000 rubles. The web chart retains its own distribution rule.

## Scheduled delivery

Only the backend schedules the weekly report, on Monday at 09:00 in SYSTEM_TIMEZONE.
The backend sends HTML to eligible users and records successful deliveries by user and period.
Manual previews do not write delivery markers. Later previews can differ after edits or account movements.
Disabling Telegram notifications does not disable manual previews.

## Other commands

### /list — список фактов

Постраничный список всех фактов (10 на страницу) с навигацией.

**API:** `list_facts(limit=10, offset=page*10)` — единственный отчёт с серверной пагинацией.

**Пример вывода:**

```
📝 Список фактов
Показано 1-10 из 47

💸 13.10.2025 | Groceries | 1 250.50 ₽
   Weekly shopping
   ID: 123

💵 13.10.2025 | Salary | 5 000.00 ₽
   ID: 124
...

[« Назад]  [2/5]  [Вперёд »]
[✅ Закрыть]
```

---

### /search — поиск

Поиск фактов по подстроке в описании ИЛИ названии категории (регистронезависимо).

**API:** `list_facts(limit=10000)` — тянет **все** факты, фильтрация на стороне бота. Вывод — до 20 результатов.

**Пример вывода:**

```
🔍 Результаты поиска
Запрос: "продукты"
Найдено: 3

💸 13.10.2025 | Продукты | 1 250.50 ₽
   Покупки на неделю
   ID: 123
...
```

---

### /export — выгрузка CSV

Экспорт всех транзакций в CSV-файл. UTF-8 с BOM (`utf-8-sig`) для корректного открытия в Excel.

**API:** `list_facts(limit=10000)` + `list_articles`.

**Формат CSV:**

```csv
Date,Category,Type,Amount,Description,ID
13.10.2025,Groceries,Expense,1250.50,Weekly shopping,123
13.10.2025,Salary,Income,5000.00,,124
```

Имя файла: `budget_export_2025-10-13.csv`. Отправляется как Telegram document.

---

### Бюджетные уведомления

Push-алерт при приближении факта к плану по статье. Проверка за текущий месяц, порог по умолчанию **90%**.

**Логика** (`NotificationService.check_budget_threshold`):
1. Берёт план и факт по статье за месяц.
2. `percent_used = factual / plan * 100`.
3. Если ≥ порога И уведомление за период ещё не слалось (`check_duplicate_notification`) → шлёт алерт + пишет запись через `create_notification`.

**Анти-дубль:** одно уведомление на (статья + период + порог). Шлётся **только владельцу** данных (`telegram_id`), не broadcast — отмечено как SECURITY FIX в коде.

**Пример вывода (≥100%):**

```
🚨 Бюджетное предупреждение
---
ЦФО: Семья
Категория: Food
Статус: ПРЕВЫШЕН
---
Статистика:
План: 15 000.00 ₽
Факт: 16 500.00 ₽
Использовано: 110%
Превышение: +1 500.00 ₽
```

Статусы: `⚠️ ДОСТИГНУТ ПОРОГ` (≥90%), `🚨 ПРЕВЫШЕН` (≥100%).

---

## Other limitations

Search and export still load large lists. Search displays up to 20 results.
The list command lacks category and type filters. These commands still fetch article metadata separately.
The bot threshold notifier can retry a duplicate alert if the duplicate check fails.
