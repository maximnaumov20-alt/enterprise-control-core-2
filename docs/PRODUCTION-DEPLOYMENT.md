# Production deployment checklist

**ECC is not production-ready.** The repository currently ships a standalone Node.js/Express + Vite application. It does not contain a maintained Dockerfile, Compose stack, Nginx gateway, PostgreSQL service or Redis service. Older references to those components described an abandoned target architecture and must not be used as deployment instructions.

## Supported deployment shape for a controlled internal test

1. Run one ECC process on a maintained host with Node.js 22+ and Bun-installed dependencies.
2. Keep the application listener on loopback by default (ECC_HOST=127.0.0.1).
3. Put a maintained reverse proxy on the same host and terminate TLS there.
4. Keep ECC_DATA_DIR on a persistent filesystem with restrictive ownership and permissions.
5. Supply secrets through a secret manager or protected service environment, never source control.
6. Restrict host firewall access to the TLS proxy and administrative access only.

This is a deployment outline, not an installer or a production-certified topology. No systemd unit, container image or cloud infrastructure is shipped in this repository.

## Network and proxy

- The application defaults to 127.0.0.1:3000; it must not be exposed directly to the public internet.
- If the reverse proxy is on another host, explicitly set ECC_HOST to a private interface address and firewall the listener to that proxy's source address.
- The application does not trust X-Real-IP or X-Forwarded-For; its in-memory login limiter sees the TCP peer. Behind a proxy, this may be the proxy address for all users.
- Do not use wildcard CORS. Set CORS_ORIGINS to the exact browser origin(s), including scheme and port where applicable.
- Configure TLS, secure protocol versions, request size/time limits, access logging and HTTP-to-HTTPS redirects at the reverse proxy.

## Secrets

Generate independent random secrets (at least 32 bytes) for ECC_SECRET_KEY and ECC_LICENSE_SIGNING_KEY. The latter is a server-side HMAC signing/verification secret. Never distribute it with client code or customer-side verifiers.

For a new database, set ECC_BOOTSTRAP_ADMIN_EMAIL, ECC_BOOTSTRAP_ADMIN_NAME and ECC_BOOTSTRAP_ADMIN_PASSWORD for the first startup only. Use a unique password from a secret manager. Remove bootstrap values after successful initialization.

## Data directory and permissions

- Set ECC_DATA_DIR to a persistent directory outside the Git working tree.
- Restrict directory ownership to the dedicated ECC service account; use the least permissive filesystem mode practical.
- Do not place backups in a public web root.
- Monitor free disk space. The JSON database and local snapshots require capacity planning and tested retention.
- Do not run multiple ECC processes against the same JSON database. There is no multi-process locking or distributed persistence layer.

## Backup and recovery

The authenticated API backup/restore endpoints operate on business data for one organization. They do not include users/password hashes, ECC commercial license state, environment secrets or the full instance state. SHA-256 verifies content integrity, not authenticity.

For a full-instance backup:
1. Stop the ECC process cleanly and verify it has exited.
2. Copy the entire ECC_DATA_DIR to encrypted off-host storage.
3. Store the required environment secrets separately in a secret manager.
4. Record the application commit/version alongside the backup.
5. Restore into an isolated host and verify database readability, administrator access, organization data and application health before declaring recovery complete.

This repository does not yet provide an automated encrypted off-host backup scheduler or certified full-instance restore. Do not claim RPO/RTO compliance until real timed restore drills have been completed.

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
