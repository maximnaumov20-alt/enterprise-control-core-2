# Product roadmap

## Текущая архитектура

Рабочая ветка проекта — Node.js 22+ / TypeScript / Express + React/Vite с JSON-файлом состояния. Старые пункты о FastAPI, PostgreSQL, Redis и Docker Compose отражали ранний целевой дизайн и не описывают текущий runtime.

## Phase 0 — foundation

- [x] Публичный репозиторий и структура приложения
- [x] Express API и health endpoint
- [x] JSON persistence с атомарной записью и fail-closed startup
- [x] CI на Bun: install, TypeScript, integration tests, production build

## Phase 1 — Community Edition

- [x] Аутентификация и scrypt password hashing
- [x] Организации, пользователи, роли и tenant scoping
- [x] Подразделения и сотрудники
- [x] Активы, программные лицензии и заявки на обслуживание
- [x] CSV import/export с валидацией и spreadsheet-formula neutralization
- [x] Базовые audit events
- [x] Интерфейс React и role-aware controls
- [x] Password change и массовый отзыв токенов пользователя через token_version

## Phase 2 — operational hardening

- [x] SHA-256 tenant-scoped API backup/restore и локальные snapshots
- [x] Restore validation и тест round-trip восстановления
- [x] Recovery drill reports с RTO/RPO измерениями
- [x] Базовые structured logs, telemetry и HTTP security headers
- [x] Login throttling для одного процесса: TCP peer по умолчанию, точный trusted-proxy IP allowlist и Nginx per-client limit example
- [x] Bootstrap admin и удаление tracked runtime/demo database
- [x] Tenant-isolation integration tests
- [x] CodeQL security-extended static analysis workflow (push, PR и weekly schedule)
- [x] Shell syntax validation backup/restore scripts in CI
- [ ] Переход с JSON на транзакционную СУБД; только после этого — multi-worker/replica support и shared distributed rate limiter
- [x] Ручные age-encrypted full-instance backup/restore scripts для Linux/systemd
- [ ] Автоматическое расписание, управляемое off-host хранилище и сертификация полного restore
- [x] Примеры hardened systemd unit и Nginx TLS reverse proxy для Linux single-host setup
- [ ] Полностью автоматизированный installer и проверка deployment на целевых ОС
- [ ] Независимый security review и penetration test
- [ ] MFA, account recovery и refresh-token rotation
- [ ] Tamper-evident audit storage

## Licensing and release governance

- [x] Community/Professional/Enterprise feature boundaries и runtime quotas
- [x] ECC1 offline license verification в серверном контуре
- [ ] Асимметричная подпись ECC1 перед любым переносом verification в недоверенную клиентскую среду
- [ ] Полный dependency/asset provenance audit и release SBOM archival
- [ ] Юридическая проверка Community/commercial licensing и contributor terms
- [ ] Коммерческие billing/support operations и внешние ERP/ITSM integrations

## Production gate

ECC не считается production-ready до завершения независимого аудита, проверки полного off-host restore, сетевой конфигурации, мониторинга, secret management и операционных процедур. Успешный CI подтверждает только автоматические проверки в репозитории.
