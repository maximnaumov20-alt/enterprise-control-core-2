# Production deployment checklist

**ECC is not production-ready.** The repository currently ships a standalone Node.js/Express + Vite application. It does not contain a maintained Dockerfile, Compose stack, preconfigured Nginx service, PostgreSQL service or Redis service. Older references to those components described an abandoned target architecture and must not be used as deployment instructions.

## Supported deployment shape for a controlled internal test

1. Run one ECC process on a maintained host with Node.js 22+ and Bun-installed dependencies.
2. Keep the application listener on loopback by default (ECC_HOST=127.0.0.1).
3. Put a maintained reverse proxy on the same host and terminate TLS there.
4. Keep ECC_DATA_DIR on a persistent filesystem with restrictive ownership and permissions.
5. Supply secrets through a secret manager or protected service environment, never source control.
6. Restrict host firewall access to the TLS proxy and administrative access only.
7. Adapt the systemd and Nginx examples to the host paths, user, domain and certificate locations; validate with systemd-analyze verify and nginx -t before enabling them.

This is a deployment example, not a production-certified topology or one-command installer. Example templates are provided in deploy/systemd/ecc.service.example and deploy/nginx/ecc.conf.example. No container image or cloud infrastructure is shipped.

## Network and proxy

- The application defaults to 127.0.0.1:3000; it must not be exposed directly to the public internet.
- If the reverse proxy is on another host, explicitly set ECC_HOST to a private interface address and firewall the listener to that proxy's source address.
- By default the application ignores X-Real-IP and X-Forwarded-For. For a directly connected local Nginx proxy, set ECC_TRUSTED_PROXY_IPS=127.0.0.1 only when Nginx overwrites X-Real-IP with $remote_addr. For a remote proxy, allowlist only its exact source IP and firewall the app listener to that proxy. CIDR ranges and X-Forwarded-For parsing are not supported. The limiter remains process-local.
- Do not use wildcard CORS. Set CORS_ORIGINS to the exact browser origin(s), including scheme and port where applicable.
- The Nginx example includes a per-client login request limit using $binary_remote_addr. It assumes Nginx is directly reached by clients. If another load balancer is in front, do not copy this trust model; configure and validate Nginx real_ip handling for exact upstream proxies first.
- Configure TLS, secure protocol versions, request size/time limits, access logging and HTTP-to-HTTPS redirects at the reverse proxy. The supplied Nginx example uses internal certificate paths so it can be adapted for an offline LAN; replace them only if your certificate deployment requires different locations.

## Secrets

Generate independent random secrets (at least 32 bytes) for ECC_SECRET_KEY and ECC_LICENSE_SIGNING_KEY. The latter is a server-side HMAC signing/verification secret. Never distribute it with client code or customer-side verifiers.

For a new database, set ECC_BOOTSTRAP_ADMIN_EMAIL, ECC_BOOTSTRAP_ADMIN_NAME and ECC_BOOTSTRAP_ADMIN_PASSWORD for the first startup only. Use a unique password from a secret manager. Remove bootstrap values after successful initialization. The systemd example expects an environment file at /etc/ecc/ecc.env; set ECC_DATA_DIR=/var/lib/ecc, ECC_HOST=127.0.0.1 and, when using the supplied local Nginx proxy, ECC_TRUSTED_PROXY_IPS=127.0.0.1. Keep the environment file readable only by root and the ECC service account as needed.

## Data directory and permissions

- Set ECC_DATA_DIR to a persistent directory outside the Git working tree.
- Restrict directory ownership to the dedicated ECC service account; use the least permissive filesystem mode practical.
- Do not place backups in a public web root.
- Monitor free disk space. The JSON database and local snapshots require capacity planning and tested retention.
- Do not run multiple ECC processes against the same JSON database. There is no multi-process locking or distributed persistence layer.

## Backup and recovery

The authenticated API backup/restore endpoints operate on business data for one organization. They do not include users/password hashes, ECC commercial license state, environment secrets or the full instance state. SHA-256 verifies content integrity, not authenticity.

For a manual encrypted full-instance backup on a Linux host managed by systemd:
1. Install age and create an age recipient/identity pair. Keep the private identity outside the ECC host.
2. Stop the ECC systemd unit and verify it is inactive.
3. Set ECC_DATA_DIR, ECC_BACKUP_DIR (a mounted off-host destination), ECC_BACKUP_SERVICE and AGE_RECIPIENT.
4. Run scripts/backup-full-instance.sh. It refuses to run while the configured service is active, writes an age-encrypted tar archive and SHA-256 sidecar, and restricts output permissions.
5. Store ECC_SECRET_KEY, ECC_LICENSE_SIGNING_KEY and other service secrets separately in a secret manager. Record the application commit/version alongside the backup.
6. For a restore drill, use an isolated host, stop its ECC service, set ECC_DATA_DIR, ECC_BACKUP_SERVICE, AGE_IDENTITY_FILE and ECC_BACKUP_FILE, then run scripts/restore-full-instance.sh. It verifies the sidecar, enforces an encrypted-input size cap, limits decrypted archive size, bounds tar listing and extraction time, caps entry count and total extracted bytes, rejects unsafe paths and special files, checks JSON syntax and retains the previous data directory as a rollback copy. Tune `ECC_RESTORE_MAX_ARCHIVE_BYTES`, `ECC_RESTORE_MAX_BYTES`, `ECC_RESTORE_MAX_ENTRIES`, `ECC_RESTORE_LIST_TIMEOUT_SECONDS` and `ECC_RESTORE_EXTRACT_TIMEOUT_SECONDS` for the installation; defaults are intentionally finite.
7. Start ECC only after verifying the restored version, secrets, administrator access, organization data and application health.

These scripts provide a manual systemd/age workflow, not an automated schedule or certification. The operator must independently verify that ECC_BACKUP_DIR is genuinely off-host and protected. Do not claim RPO/RTO compliance until real timed restore drills have been completed.

## Operations and release gate

Before a controlled pilot, configure host patching, firewall, service supervision, disk monitoring, log rotation, alerting, secret rotation and incident response. Pin and review dependencies and runtime versions.

Before production use, complete:
- Independent threat model, security review and penetration test.
- MFA and secure account recovery.
- Shared rate-limit store if deploying multiple workers/instances.
- Migration from JSON persistence to a transactional database before any multi-process deployment.
- Tamper-evident audit retention.
- Encrypted off-host backup automation and isolated restore certification.
- Dependency and release SBOM governance.
- Legal review of licensing and commercial terms.

A passing CI run is not production certification.
