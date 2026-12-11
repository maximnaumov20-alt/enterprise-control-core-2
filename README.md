# Enterprise Control Center (ECC)

Платформа управления ИТ-активами, программными лицензиями, заявками на обслуживание, сотрудниками и аудитом.

> **Статус:** проект находится в активной разработке. Базовые API, RBAC, изоляция организаций, JSON persistence, локальные резервные копии, recovery drills и CI реализованы. Это не production-certified продукт. До загрузки реальных чувствительных данных необходимы внешняя инфраструктура, эксплуатационные процедуры и независимый аудит.

## Текущая архитектура

- **Backend:** Node.js 22+, TypeScript, Express (server.ts и модули в server/).
- **Frontend:** React 19, TypeScript, Vite (src/App.tsx, src/api.ts).
- **Хранилище:** JSON-файл ECC_DATA_DIR/ecc_store.json; локальные снимки в ECC_DATA_DIR/backups/.
- **Аутентификация:** пароли scrypt, короткоживущие HMAC-SHA256 bearer-токены, отзыв токенов через token_version.
- **Авторизация:** роли admin, editor, viewer; API-операции ограничены организацией пользователя.
- **Login throttling:** локальный in-memory fixed-window counter на процесс. По умолчанию ключ по TCP peer address; для reverse proxy можно явно задать ECC_TRUSTED_PROXY_IPS (точные IP) при условии, что proxy перезаписывает X-Real-IP. X-Forwarded-For не используется. Между workers/репликами счётчик не распределяется.
- **Лицензирование:** проверка ECC1 HMAC-SHA256 выполняется серверным кодом; отдельный ECC_LICENSE_SIGNING_KEY обязателен для активации. Не распространяйте этот секрет вместе с клиентским ПО.

## Требования и запуск

Требуется Node.js 22+ и Bun (для установки зависимостей, тестов и сборки).

Установка и проверки:

    bun install --frozen-lockfile
    bun run lint
    bun run test
    bun run build

Настройте секреты в защищённом окружении, затем запустите:

    NODE_ENV=production bun run start

Сервер по умолчанию слушает только 127.0.0.1:3000. Для reverse proxy на отдельном хосте задайте ECC_HOST на приватный интерфейс и ограничьте доступ firewall-ом. TLS должен завершаться на поддерживаемом reverse proxy.

Проверка: GET /health.

## Ключевые переменные

- ECC_HOST, ECC_PORT — bind address и порт (по умолчанию 127.0.0.1:3000).
- ECC_DATA_DIR — постоянный каталог данных (по умолчанию ./var/ecc-data).
- ECC_SECRET_KEY — уникальный секрет подписи bearer-токенов, минимум 32 байта.
- ECC_LICENSE_SIGNING_KEY — отдельный секрет ECC1, минимум 32 байта; без него коммерческая активация выключена.
- ECC_BOOTSTRAP_ADMIN_EMAIL, ECC_BOOTSTRAP_ADMIN_NAME, ECC_BOOTSTRAP_ADMIN_PASSWORD — нужны при первом запуске пустой БД или миграции старой БД.
- ACCESS_TOKEN_MINUTES — 5–60 минут.
- AUTH_RATE_LIMIT_MAX, AUTH_RATE_LIMIT_WINDOW_SECONDS — локальный лимит входа.
- ECC_TRUSTED_PROXY_IPS — необязательный список точных IP непосредственных доверенных proxy peers; CIDR не поддерживается.
- CORS_ORIGINS — точные разрешённые origins; wildcard запрещён.
- ECC_BACKUP_RETENTION_COUNT — число локальных снимков на организацию.
- ECC_STRUCTURED_LOGS — JSON-логи в stdout при значении true.

Полный перечень и процедура установки: docs/INSTALL-AND-UPGRADE.md.

## Редакции

- **Community:** базовые функции с квотами.
- **Professional / Enterprise:** проверка офлайн-лицензий ECC1, расширенные квоты и дополнительные отчёты. Юридические и коммерческие условия ещё требуют отдельной проработки.

## Ограничения, важные до пилота

- JSON-файл не является подходящей базой данных для горизонтального масштабирования или конкурентной многопроцессной записи.
- Login rate limiter работает только в одном процессе.
- API-backup содержит бизнес-данные одной организации, а не полную копию экземпляра.
- Для ручного Linux/systemd full-instance backup/restore добавлены scripts/backup-full-instance.sh и scripts/restore-full-instance.sh; автоматического расписания и сертифицированного восстановления пока нет.
- Полный DR также требует независимого off-host хранилища, защищённого хранения секретов и измеренных restore drills.
- Нет независимого penetration test, MFA, восстановления пароля, tamper-evident audit storage или production certification.

См. docs/SECURITY.md, docs/PRODUCTION-DEPLOYMENT.md и docs/ROADMAP.md.
