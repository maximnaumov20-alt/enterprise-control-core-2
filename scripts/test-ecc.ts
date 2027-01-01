import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveLicenseSigningKey, signOfflineLicenseToken } from '../server/licensing';
import { hashPassword, verifyPassword } from '../server/password';
import { writeDatabaseAtomically } from '../server/persistence';

const TEST_PORT = 3999;
const TEST_LICENSE_SIGNING_KEY = 'ecc-test-offline-license-signing-key-at-least-32-bytes';
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForHealth(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return res;
    } catch {
      // Server still booting
    }
    await sleep(200);
  }
  throw new Error(`ECC API server failed to respond within ${timeoutMs}ms`);
}

async function login(email: string, password: string, headers: Record<string, string> = {}) {
  const body = new URLSearchParams({ username: email, password });
  const res = await fetch(`${BASE_URL}/api/v1/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body
  });
  return { status: res.status, headers: res.headers, json: await res.json() };
}

async function apiJson(route: string, token: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE_URL}${route}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {})
    }
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json, text };
}

function assertAtomicDatabasePersistence() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-atomic-db-'));
  const dbFile = path.join(tempDir, 'ecc_store.json');
  try {
    fs.writeFileSync(dbFile, '{"version":1}', 'utf-8');
    writeDatabaseAtomically(dbFile, '{"version":2}');
    assert.equal(fs.readFileSync(dbFile, 'utf-8'), '{"version":2}',
      'Atomic persistence must replace the complete database snapshot.');

    const blockedTarget = path.join(tempDir, 'blocked-target');
    fs.mkdirSync(blockedTarget);
    let rollbackCalled = false;
    assert.throws(
      () => writeDatabaseAtomically(blockedTarget, '{"mustNotPersist":true}', () => { rollbackCalled = true; }),
      'A failed rename must be reported to the caller.'
    );
    assert.equal(rollbackCalled, true, 'A failed persistence attempt must trigger in-memory rollback.');
    assert.equal(fs.statSync(blockedTarget).isDirectory(), true,
      'A failed write must not damage the existing destination.');
    const leftovers = fs.readdirSync(tempDir).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'Failed writes must clean up temporary files.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function assertSigningKeysFailClosed(tsxBin: string) {
  const missingTokenKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-no-token-key-'));
  const missingTokenKeyProc = spawn(tsxBin, ['server.ts'], {
    env: {
      ...process.env,
      ECC_PORT: '3994',
      ECC_DATA_DIR: missingTokenKeyDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: '',
      ECC_LICENSE_SIGNING_KEY: TEST_LICENSE_SIGNING_KEY,
      ECC_BOOTSTRAP_ADMIN_EMAIL: 'keytest@example.com',
      ECC_BOOTSTRAP_ADMIN_NAME: 'Key Test Admin',
      ECC_BOOTSTRAP_ADMIN_PASSWORD: 'KeyTestBootstrapPassword123!'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let missingTokenStderr = '';
  missingTokenKeyProc.stderr.on('data', chunk => { missingTokenStderr += chunk.toString(); });
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        missingTokenKeyProc.kill('SIGKILL');
        reject(new Error('Server did not exit after missing ECC_SECRET_KEY.'));
      }, 10000);
      missingTokenKeyProc.once('exit', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.notEqual(exitCode, 0, 'Server must refuse to start without ECC_SECRET_KEY.');
    assert.match(missingTokenStderr, /ECC_SECRET_KEY must be configured/i);
    assert.equal(
      fs.existsSync(path.join(missingTokenKeyDir, 'ecc_store.json')),
      false,
      'Server must validate ECC_SECRET_KEY before creating or migrating a database.'
    );
  } finally {
    if (missingTokenKeyProc.pid && missingTokenKeyProc.exitCode === null) missingTokenKeyProc.kill('SIGKILL');
    fs.rmSync(missingTokenKeyDir, { recursive: true, force: true });
  }

  const missingLicenseKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-no-license-key-'));
  const port = 3993;
  const missingLicenseKeyProc = spawn(tsxBin, ['server.ts'], {
    env: {
      ...process.env,
      ECC_PORT: String(port),
      ECC_DATA_DIR: missingLicenseKeyDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: 'ecc-token-key-required-test-secret-at-least-32-bytes',
      ECC_LICENSE_SIGNING_KEY: '',
      ECC_BOOTSTRAP_ADMIN_EMAIL: 'license-test@example.com',
      ECC_BOOTSTRAP_ADMIN_NAME: 'License Test Admin',
      ECC_BOOTSTRAP_ADMIN_PASSWORD: 'LicenseTestBootstrapPassword123!'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let licenseStderr = '';
  missingLicenseKeyProc.stderr.on('data', chunk => { licenseStderr += chunk.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 75; attempt += 1) {
      try {
        const health = await fetch(`${baseUrl}/health`);
        if (health.ok) { ready = true; break; }
      } catch { /* server is still starting */ }
      await sleep(200);
    }
    assert.equal(ready, true, `Server with no commercial license key should still start: ${licenseStderr}`);
    const loginResponse = await fetch(`${baseUrl}/api/v1/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'license-test@example.com', password: 'LicenseTestBootstrapPassword123!' })
    });
    assert.equal(loginResponse.status, 200);
    const token = (await loginResponse.json() as any).access_token as string;
    const activation = await fetch(`${baseUrl}/api/v1/system/license/activate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: 'ECC1.invalid.signature' })
    });
    assert.equal(activation.status, 503, 'Commercial license activation must be disabled without its signing key.');
    assert.equal((await activation.json() as any).code, 'license_signing_not_configured');
  } finally {
    if (missingLicenseKeyProc.pid && missingLicenseKeyProc.exitCode === null) missingLicenseKeyProc.kill('SIGTERM');
    fs.rmSync(missingLicenseKeyDir, { recursive: true, force: true });
  }

  const originalLicenseKey = process.env.ECC_LICENSE_SIGNING_KEY;
  try {
    delete process.env.ECC_LICENSE_SIGNING_KEY;
    assert.deepEqual(resolveLicenseSigningKey(), { key: '', configured: false });
  } finally {
    if (originalLicenseKey === undefined) delete process.env.ECC_LICENSE_SIGNING_KEY;
    else process.env.ECC_LICENSE_SIGNING_KEY = originalLicenseKey;
  }
}

async function assertMissingBootstrapFailsClosed(tsxBin: string) {
  const emptyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-no-bootstrap-'));
  const proc = spawn(tsxBin, ['server.ts'], {
    env: {
      ...process.env,
      ECC_PORT: '3997',
      ECC_DATA_DIR: emptyDataDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: 'ecc-no-bootstrap-test-secret-key-at-least-32-bytes',
      ECC_LICENSE_SIGNING_KEY: TEST_LICENSE_SIGNING_KEY,
      ECC_BOOTSTRAP_ADMIN_EMAIL: '',
      ECC_BOOTSTRAP_ADMIN_NAME: '',
      ECC_BOOTSTRAP_ADMIN_PASSWORD: ''
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error('Server did not exit after missing bootstrap credentials.'));
      }, 10000);
      proc.once('exit', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.notEqual(exitCode, 0, 'Fresh install must refuse to start without bootstrap credentials.');
    assert.equal(fs.existsSync(path.join(emptyDataDir, 'ecc_store.json')), false,
      'Missing bootstrap credentials must not create a database.');
    assert.match(stderr, /ECC_BOOTSTRAP_ADMIN_EMAIL must be set/i);
  } finally {
    if (proc.pid && proc.exitCode === null) proc.kill('SIGKILL');
    fs.rmSync(emptyDataDir, { recursive: true, force: true });
  }
}

async function assertLegacyDemoAccountsMigrateWithBackup(tsxBin: string) {
  const legacyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-legacy-migration-'));
  const dbFile = path.join(legacyDataDir, 'ecc_store.json');
  const now = new Date().toISOString();
  const [legacyAdminHash, legacyEditorHash, legacyViewerHash] = await Promise.all([
    hashPassword('LegacyAdminPassword123!'),
    hashPassword('LegacyEditorPassword123!'),
    hashPassword('LegacyViewerPassword123!')
  ]);
  const legacyDatabase = {
    organizations: [{ id: 1, name: 'Legacy Test Organization', created_at: now }],
    users: [
      { id: 1, organization_id: 1, email: 'admin@example.com', full_name: 'Old Admin', password_hash: legacyAdminHash, role: 'admin', is_active: true, token_version: 1, version: 1, created_at: now },
      { id: 2, organization_id: 1, email: 'editor@example.com', full_name: 'Old Editor', password_hash: legacyEditorHash, role: 'editor', is_active: true, token_version: 1, version: 1, created_at: now },
      { id: 3, organization_id: 1, email: 'viewer@example.com', full_name: 'Old Viewer', password_hash: legacyViewerHash, role: 'viewer', is_active: true, token_version: 1, version: 1, created_at: now }
    ],
    departments: [],
    employees: [],
    assets: [{ id: 7, organization_id: 1, name: 'Preserved Asset', asset_tag: 'MIG-007', category: 'Test', manufacturer: null, model: null, serial_number: null, assigned_to: null, status: 'active', created_at: now, updated_at: now, version: 1 }],
    maintenanceRequests: [],
    softwareLicenses: [],
    auditEvents: [],
    recoveryDrills: [],
    licenses: [],
    counters: { user: 3, department: 0, employee: 0, asset: 7, maintenance: 0, software: 0, audit: 0, recoveryDrill: 0 }
  };
  fs.writeFileSync(dbFile, JSON.stringify(legacyDatabase, null, 2), 'utf-8');

  const port = 3996;
  const proc = spawn(tsxBin, ['server.ts'], {
    env: {
      ...process.env,
      ECC_PORT: String(port),
      ECC_DATA_DIR: legacyDataDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: 'ecc-legacy-migration-test-secret-key-at-least-32-bytes',
      ECC_LICENSE_SIGNING_KEY: TEST_LICENSE_SIGNING_KEY,
      ECC_BOOTSTRAP_ADMIN_EMAIL: 'owner.new@example.com',
      ECC_BOOTSTRAP_ADMIN_NAME: 'New ECC Owner',
      ECC_BOOTSTRAP_ADMIN_PASSWORD: 'NewBootstrapPassword123!'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });

  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 75; attempt += 1) {
      try {
        const health = await fetch(`${baseUrl}/health`);
        if (health.ok) { ready = true; break; }
      } catch { /* server is still starting */ }
      await sleep(200);
    }
    assert.equal(ready, true, `Legacy migration server did not start: ${stderr}`);

    const oldLogin = await fetch(`${baseUrl}/api/v1/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'admin@example.com', password: 'LegacyAdminPassword123!' })
    });
    assert.equal(oldLogin.status, 401, 'Legacy administrator credentials must stop working.');

    const newLogin = await fetch(`${baseUrl}/api/v1/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'owner.new@example.com', password: 'NewBootstrapPassword123!' })
    });
    assert.equal(newLogin.status, 200);
    const newToken = (await newLogin.json() as any).access_token as string;

    const usersResponse = await fetch(`${baseUrl}/api/v1/users`, {
      headers: { Authorization: `Bearer ${newToken}` }
    });
    assert.equal(usersResponse.status, 200);
    const migratedUsers = await usersResponse.json() as any[];
    assert.equal(migratedUsers.length, 3, 'Legacy account IDs should be preserved for existing references.');
    assert.equal(migratedUsers.find(u => u.role === 'admin')?.email, 'owner.new@example.com');
    assert.equal(migratedUsers.filter(u => u.role !== 'admin').every(u => !u.is_active), true);

    const persisted = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
    assert.equal(persisted.assets[0].asset_tag, 'MIG-007', 'Existing business records must survive migration.');
    assert.equal(persisted.securityBootstrapVersion, 1, 'Successful migration must be marked to avoid resetting admin credentials on every restart.');
    const backupsDir = path.join(legacyDataDir, 'backups');
    const backups = fs.readdirSync(backupsDir).filter(name => name.startsWith('ecc-pre-admin-bootstrap-'));
    assert.equal(backups.length, 1, 'Migration must create a pre-change database backup.');
    const backup = JSON.parse(fs.readFileSync(path.join(backupsDir, backups[0]), 'utf-8'));
    assert.equal(backup.users[0].email, 'admin@example.com');
  } finally {
    if (proc.pid && proc.exitCode === null) proc.kill('SIGTERM');
    fs.rmSync(legacyDataDir, { recursive: true, force: true });
  }
}

async function assertTenantIsolation(tsxBin: string) {
  const tenantDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-tenant-isolation-'));
  const now = new Date().toISOString();
  const [orgOneHash, orgTwoHash] = await Promise.all([
    hashPassword('TenantOnePassword123!'),
    hashPassword('TenantTwoPassword123!')
  ]);
  const database = {
    securityBootstrapVersion: 1,
    organizations: [
      { id: 1, name: 'Tenant One', created_at: now },
      { id: 2, name: 'Tenant Two', created_at: now }
    ],
    users: [
      { id: 1, organization_id: 1, email: 'tenant-one@example.com', full_name: 'Tenant One Admin', password_hash: orgOneHash, role: 'admin', is_active: true, token_version: 1, version: 1, created_at: now },
      { id: 2, organization_id: 2, email: 'tenant-two@example.com', full_name: 'Tenant Two Admin', password_hash: orgTwoHash, role: 'admin', is_active: true, token_version: 1, version: 1, created_at: now }
    ],
    departments: [
      { id: 1, organization_id: 1, version: 1, name: 'Tenant One Dept', code: 'ONE', created_at: now },
      { id: 2, organization_id: 2, version: 1, name: 'Tenant Two Dept', code: 'TWO', created_at: now }
    ],
    employees: [
      { id: 1, organization_id: 1, version: 1, employee_number: 'ONE-1', full_name: 'Tenant One Employee', department_id: 1, email: null, job_title: null, phone: null, is_active: true, created_at: now, updated_at: now },
      { id: 2, organization_id: 2, version: 1, employee_number: 'TWO-1', full_name: 'Tenant Two Employee', department_id: 2, email: null, job_title: null, phone: null, is_active: true, created_at: now, updated_at: now }
    ],
    assets: [
      { id: 101, organization_id: 1, name: 'Tenant One Asset', asset_tag: 'ONE-101', category: 'Test', manufacturer: null, model: null, serial_number: null, assigned_to: null, status: 'active', created_at: now, updated_at: now, version: 1 },
      { id: 202, organization_id: 2, name: 'Tenant Two Asset', asset_tag: 'TWO-202', category: 'Test', manufacturer: null, model: null, serial_number: null, assigned_to: null, status: 'active', created_at: now, updated_at: now, version: 1 }
    ],
    maintenanceRequests: [
      { id: 1, organization_id: 1, asset_id: 101, requested_by_user_id: 1, assigned_to_user_id: null, title: 'Tenant One Request', description: 'Private to tenant one', priority: 'normal', status: 'open', created_at: now, updated_at: now, resolved_at: null, version: 1 },
      { id: 2, organization_id: 2, asset_id: 202, requested_by_user_id: 2, assigned_to_user_id: null, title: 'Tenant Two Request', description: 'Private to tenant two', priority: 'normal', status: 'open', created_at: now, updated_at: now, resolved_at: null, version: 1 }
    ],
    softwareLicenses: [],
    auditEvents: [],
    recoveryDrills: [],
    licenses: [],
    counters: { user: 2, department: 2, employee: 2, asset: 202, maintenance: 2, software: 0, audit: 0, recoveryDrill: 0 }
  };
  fs.writeFileSync(path.join(tenantDataDir, 'ecc_store.json'), JSON.stringify(database, null, 2), 'utf-8');

  const port = 3992;
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(tsxBin, ['server.ts'], {
    env: {
      ...process.env,
      ECC_PORT: String(port),
      ECC_DATA_DIR: tenantDataDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: 'ecc-tenant-isolation-test-secret-key-at-least-32-bytes',
      ECC_LICENSE_SIGNING_KEY: TEST_LICENSE_SIGNING_KEY,
      ECC_TRUSTED_PROXY_IPS: '127.0.0.1',
      AUTH_RATE_LIMIT_MAX: '2'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 75; attempt += 1) {
      try {
        const health = await fetch(`${baseUrl}/health`);
        if (health.ok) { ready = true; break; }
      } catch { /* server is still starting */ }
      await sleep(200);
    }
    assert.equal(ready, true, `Tenant isolation test server failed to start: ${stderr}`);

    async function tenantLogin(email: string, password: string): Promise<string> {
      const response = await fetch(`${baseUrl}/api/v1/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: email, password })
      });
      assert.equal(response.status, 200);
      return (await response.json() as any).access_token as string;
    }
    const tokenOne = await tenantLogin('tenant-one@example.com', 'TenantOnePassword123!');
    const tokenTwo = await tenantLogin('tenant-two@example.com', 'TenantTwoPassword123!');

    async function loginViaTrustedProxy(realIp: string): Promise<number> {
      const response = await fetch(`${baseUrl}/api/v1/auth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Real-IP': realIp,
          'X-Forwarded-For': '203.0.113.250'
        },
        body: new URLSearchParams({ username: 'unknown@example.com', password: 'wrong-password' })
      });
      return response.status;
    }
    assert.equal(await loginViaTrustedProxy('198.51.100.10'), 401);
    assert.equal(await loginViaTrustedProxy('198.51.100.10'), 401);
    assert.equal(await loginViaTrustedProxy('198.51.100.20'), 401,
      'Distinct client IPs from the configured trusted proxy must have separate rate-limit buckets.');
    assert.equal(await loginViaTrustedProxy('198.51.100.10'), 429,
      'Repeated attempts from one client IP must hit its rate-limit bucket.');

    async function tenantGet(route: string, token: string) {
      const response = await fetch(`${baseUrl}${route}`, { headers: { Authorization: `Bearer ${token}` } });
      return { status: response.status, json: response.headers.get('content-type')?.includes('application/json') ? await response.json() : null };
    }
    const assetsOne = await tenantGet('/api/v1/assets', tokenOne);
    assert.equal(assetsOne.status, 200);
    const assetsTwo = await tenantGet('/api/v1/assets', tokenTwo);
    assert.equal(assetsTwo.status, 200);
    const telemetryOne = await tenantGet('/api/v1/system/telemetry', tokenOne);
    assert.equal(telemetryOne.status, 200);
    assert.ok(telemetryOne.json.recent_logs.every((entry: any) => entry.organization_id === 1),
      'Tenant one telemetry must contain only tenant one HTTP logs.');
    assert.equal(telemetryOne.json.recent_logs.some((entry: any) => entry.user_id === 2), false,
      'Tenant one telemetry must not expose tenant two user activity.');
    const telemetryTwo = await tenantGet('/api/v1/system/telemetry', tokenTwo);
    assert.equal(telemetryTwo.status, 200);
    assert.ok(telemetryTwo.json.recent_logs.every((entry: any) => entry.organization_id === 2),
      'Tenant two telemetry must contain only tenant two HTTP logs.');
    assert.equal(telemetryTwo.json.recent_logs.some((entry: any) => entry.user_id === 1), false,
      'Tenant two telemetry must not expose tenant one user activity.');
    assert.deepEqual(assetsOne.json.map((asset: any) => asset.id), [101]);
    assert.equal((await tenantGet('/api/v1/assets/202', tokenOne)).status, 404);
    assert.equal((await tenantGet('/api/v1/maintenance-requests/2', tokenOne)).status, 404);
    assert.deepEqual((await tenantGet('/api/v1/departments', tokenOne)).json.map((item: any) => item.id), [1]);
    assert.deepEqual((await tenantGet('/api/v1/employees', tokenOne)).json.map((item: any) => item.id), [1]);
    assert.deepEqual((await tenantGet('/api/v1/users', tokenOne)).json.map((item: any) => item.id), [1]);

    const otherTenantAsset = await fetch(`${baseUrl}/api/v1/assets/202`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenOne}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: 1, name: 'Cross-tenant overwrite' })
    });
    assert.equal(otherTenantAsset.status, 404);
    const backupResponse = await fetch(`${baseUrl}/api/v1/system/backup`, {
      headers: { Authorization: `Bearer ${tokenOne}` }
    });
    assert.equal(backupResponse.status, 200);
    const backup = await backupResponse.json() as any;
    assert.equal(backup.organization.id, 1);
    assert.deepEqual(backup.assets.map((asset: any) => asset.id), [101]);
    assert.equal(JSON.stringify(backup).includes('Tenant Two'), false);

    // Restore must round-trip only the authenticated tenant's business data.
    const changedAsset = await fetch(`${baseUrl}/api/v1/assets/101`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenOne}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: 1, name: 'Temporarily changed asset' })
    });
    assert.equal(changedAsset.status, 200);
    const restoreResponse = await fetch(`${baseUrl}/api/v1/system/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenOne}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(backup)
    });
    assert.equal(restoreResponse.status, 200, 'A verified tenant backup must restore successfully.');
    const restoredAsset = await tenantGet('/api/v1/assets/101', tokenOne);
    assert.equal(restoredAsset.status, 200);
    assert.equal(restoredAsset.json.name, 'Tenant One Asset');
    const tenantTwoAfterRestore = await tenantGet('/api/v1/assets/202', tokenTwo);
    assert.equal(tenantTwoAfterRestore.status, 200);
    assert.equal(tenantTwoAfterRestore.json.name, 'Tenant Two Asset',
      'Restoring tenant one must not modify tenant two records.');

    // A checksum mismatch must be rejected before any collection is mutated.
    const tamperedBackup = structuredClone(backup);
    tamperedBackup.assets[0].name = 'Tampered asset';
    const rejectedRestore = await fetch(`${baseUrl}/api/v1/system/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenOne}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(tamperedBackup)
    });
    assert.equal(rejectedRestore.status, 422);
    const assetAfterRejectedRestore = await tenantGet('/api/v1/assets/101', tokenOne);
    assert.equal(assetAfterRejectedRestore.json.name, 'Tenant One Asset',
      'A checksum-invalid backup must not change persisted business data.');

    // Even a correctly re-signed tenant backup must not reference another tenant's rows.
    const crossTenantReferenceBackup = structuredClone(backup);
    crossTenantReferenceBackup.employees[0].department_id = 2;
    const canonicalBackup = {
      schema_version: crossTenantReferenceBackup.schema_version ?? '1.0',
      exported_at: crossTenantReferenceBackup.exported_at ?? null,
      organization: crossTenantReferenceBackup.organization ?? null,
      departments: crossTenantReferenceBackup.departments ?? [],
      employees: crossTenantReferenceBackup.employees ?? [],
      assets: crossTenantReferenceBackup.assets ?? [],
      software_licenses: crossTenantReferenceBackup.software_licenses ?? [],
      maintenance_requests: crossTenantReferenceBackup.maintenance_requests ?? [],
      audit_events: crossTenantReferenceBackup.audit_events ?? [],
      recovery_drills: crossTenantReferenceBackup.recovery_drills ?? []
    };
    crossTenantReferenceBackup.integrity.digest = crypto.createHash('sha256')
      .update(JSON.stringify(canonicalBackup)).digest('hex');
    const crossTenantReferenceRestore = await fetch(`${baseUrl}/api/v1/system/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenOne}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(crossTenantReferenceBackup)
    });
    assert.equal(crossTenantReferenceRestore.status, 422,
      'A valid checksum must not allow restored records to reference another tenant\'s department.');
    assert.equal((await tenantGet('/api/v1/assets/101', tokenOne)).json.name, 'Tenant One Asset');
  } finally {
    if (proc.pid && proc.exitCode === null) proc.kill('SIGTERM');
    await sleep(200);
    fs.rmSync(tenantDataDir, { recursive: true, force: true });
  }
}

async function assertCorruptDatabaseFailsClosed(tsxBin: string) {
  const corruptDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-corrupt-db-'));
  const dbFile = path.join(corruptDataDir, 'ecc_store.json');
  const corruptContents = '{"organizations":';
  fs.writeFileSync(dbFile, corruptContents, 'utf-8');

  const proc = spawn(tsxBin, ['server.ts'], {
    env: {
      ...process.env,
      ECC_PORT: '3998',
      ECC_DATA_DIR: corruptDataDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: 'ecc-corrupt-db-test-secret-key-at-least-32-bytes',
      ECC_LICENSE_SIGNING_KEY: 'ecc-corrupt-db-license-key-at-least-32-bytes'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });

  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error('Server did not exit after detecting a corrupt database file.'));
      }, 10000);
      proc.once('exit', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.notEqual(exitCode, 0, 'Server must refuse to start with a corrupt database file.');
    assert.equal(fs.readFileSync(dbFile, 'utf-8'), corruptContents, 'Corrupt database must remain untouched.');
    assert.match(stderr, /no seed fallback will be used/i);
  } finally {
    if (proc.pid && proc.exitCode === null) proc.kill('SIGKILL');
    fs.rmSync(corruptDataDir, { recursive: true, force: true });
  }
}

async function runTests() {
  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx');
  assertAtomicDatabasePersistence();
  console.log('✓ Atomic database persistence replaces complete snapshots and propagates write failures.');

  assert.equal(await verifyPassword('legacy-password', 'legacy-password'), false,
    'Legacy plaintext password values must never authenticate.');
  const passwordHash = await hashPassword('StrongTestPassword123!');
  assert.equal(await verifyPassword('StrongTestPassword123!', passwordHash), true);
  assert.equal(await verifyPassword('WrongPassword123!', passwordHash), false);
  await assertSigningKeysFailClosed(tsxBin);
  await assertMissingBootstrapFailsClosed(tsxBin);
  await assertCorruptDatabaseFailsClosed(tsxBin);
  await assertLegacyDemoAccountsMigrateWithBackup(tsxBin);
  await assertTenantIsolation(tsxBin);
  console.log('✓ Multi-tenant API isolation across assets, maintenance, departments, employees, users and backups.');
  console.log('✓ Password storage, required first-run bootstrap, legacy-account migration backup and corrupt-database fail-closed checks.');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-test-'));
  const serverProc = spawn(tsxBin, ['server.ts'], {
    detached: true,
    env: {
      ...process.env,
      ECC_PORT: String(TEST_PORT),
      ECC_DATA_DIR: tmpDataDir,
      ECC_DISABLE_VITE: 'true',
      ECC_SECRET_KEY: 'ecc-automated-test-secret-key-at-least-32-bytes-long',
      ECC_LICENSE_SIGNING_KEY: TEST_LICENSE_SIGNING_KEY,
      ECC_BOOTSTRAP_ADMIN_EMAIL: 'admin.test@example.com',
      ECC_BOOTSTRAP_ADMIN_NAME: 'ECC Test Administrator',
      ECC_BOOTSTRAP_ADMIN_PASSWORD: 'TestBootstrapPassword123!',
      ACCESS_TOKEN_MINUTES: '20',
      AUTH_RATE_LIMIT_MAX: '8',
      AUTH_RATE_LIMIT_WINDOW_SECONDS: '60',
      ECC_BACKUP_RETENTION_COUNT: '2',
      ECC_TEST_RENAME_FAILURE_MARKER: path.join(tmpDataDir, 'fail-next-db-rename'),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require', path.resolve(process.cwd(), 'scripts/test-support/fail-db-rename.cjs')].filter(Boolean).join(' '),
      CORS_ORIGINS: 'https://ecc.example.com'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderrBuf = '';
  serverProc.stderr.on('data', chunk => {
    stderrBuf += chunk.toString();
  });

  try {
    // 1. Health + security headers
    const healthRes = await waitForHealth();
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('cache-control'), 'no-store');
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    assert.match(healthRes.headers.get('content-security-policy') || '', /default-src 'none'/);
    console.log('✓ 1. Healthcheck & API security headers');

    // 2. Bad JSON 400 + Unknown /api/* 404 + Strict CORS
    const badJsonRes = await fetch(`${BASE_URL}/api/v1/assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken": '
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(typeof badJsonBody.detail, 'string');

    const unknownApiRes = await fetch(`${BASE_URL}/api/v1/does-not-exist`);
    assert.equal(unknownApiRes.status, 404);
    assert.equal(unknownApiRes.headers.get('content-type')?.includes('application/json'), true);

    const corsAllowed = await fetch(`${BASE_URL}/health`, {
      headers: { Origin: 'https://ecc.example.com' }
    });
    assert.equal(corsAllowed.headers.get('access-control-allow-origin'), 'https://ecc.example.com');

    const corsDenied = await fetch(`${BASE_URL}/health`, {
      headers: { Origin: 'https://evil.example.org' }
    });
    assert.equal(corsDenied.headers.get('access-control-allow-origin'), null);
    console.log('✓ 2. Malformed JSON 400, clean API 404 & strict CORS allowlist');

    // 3. Auth login & 20m TTL + 401 WWW-Authenticate
    const initialUsers = await apiJson('/api/v1/users', (await login('admin.test@example.com', 'TestBootstrapPassword123!', { 'X-Real-IP': '198.51.100.09' })).json.access_token);
    assert.equal(initialUsers.status, 200);
    assert.equal(initialUsers.json.length, 1, 'Fresh install must create only the bootstrap administrator.');
    const badLogin = await login('admin.test@example.com', 'wrong-password', { 'X-Real-IP': '198.51.100.10' });
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.headers.get('www-authenticate'), 'Bearer');

    const adminLogin = await login('admin.test@example.com', 'TestBootstrapPassword123!', { 'X-Real-IP': '198.51.100.11' });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.token_type, 'bearer');
    assert.equal(adminLogin.json.expires_in, 1200);
    const adminToken = adminLogin.json.access_token as string;
    console.log('✓ 3. Auth 401 WWW-Authenticate & 20-minute JWT/Bearer TTL (1200s)');

    // 5. User creation, duplicate email 409, weak password 422, disable/re-enable token revocation, password change revocation
    const dupUser = await apiJson('/api/v1/users', adminToken, {
      method: 'POST',
      body: JSON.stringify({ email: 'admin.test@example.com', full_name: 'Dup', password: 'StrongPassword123', role: 'viewer' })
    });
    assert.equal(dupUser.status, 409);

    const weakUser = await apiJson('/api/v1/users', adminToken, {
      method: 'POST',
      body: JSON.stringify({ email: 'weak@example.com', full_name: 'Weak', password: 'short', role: 'viewer' })
    });
    assert.equal(weakUser.status, 422);

    const editorCreate = await apiJson('/api/v1/users', adminToken, {
      method: 'POST',
      body: JSON.stringify({ email: 'editor.test@example.com', full_name: 'Editor User', password: 'EditorPassword123!', role: 'editor' })
    });
    assert.equal(editorCreate.status, 201);
    const editorUser = editorCreate.json;

    const viewerCreate = await apiJson('/api/v1/users', adminToken, {
      method: 'POST',
      body: JSON.stringify({ email: 'viewer.test@example.com', full_name: 'Viewer User', password: 'ViewerPassword123!', role: 'viewer' })
    });
    assert.equal(viewerCreate.status, 201);
    const viewerUser = viewerCreate.json;

    // User creation rejects non-object bodies, unknown keys, and invalid field types without creating records.
    for (const invalidBody of [
      [],
      { email: 123, full_name: 'Invalid', password: 'StrongPassword123!', role: 'viewer' },
      { email: 'bad-name@example.com', full_name: { value: 'Invalid' }, password: 'StrongPassword123!', role: 'viewer' },
      { email: 'long@example.com', full_name: 'x'.repeat(121), password: 'StrongPassword123!', role: 'viewer' },
      { email: 'extra@example.com', full_name: 'Extra', password: 'StrongPassword123!', role: 'viewer', is_active: false }
    ]) {
      const invalidCreate = await apiJson('/api/v1/users', adminToken, {
        method: 'POST',
        body: JSON.stringify(invalidBody)
      });
      assert.equal(invalidCreate.status, 422);
    }

    // User PATCH rejects coercive versions, malformed values, unknown keys, and malformed route IDs without mutation.
    const userBeforeInvalidPatch = await apiJson('/api/v1/users/' + editorUser.id, adminToken);
    for (const invalidPatch of [
      { expected_version: '1', full_name: 'Changed' },
      { expected_version: 1.5, full_name: 'Changed' },
      { expected_version: 0, full_name: 'Changed' },
      { expected_version: userBeforeInvalidPatch.json.version, full_name: { value: 'Changed' } },
      { expected_version: userBeforeInvalidPatch.json.version, full_name: 'x'.repeat(121) },
      { expected_version: userBeforeInvalidPatch.json.version, role: ['admin'] },
      { expected_version: userBeforeInvalidPatch.json.version, is_active: 'false' },
      { expected_version: userBeforeInvalidPatch.json.version, password: 'UnexpectedPassword123!' }
    ]) {
      const invalidPatchRes = await apiJson('/api/v1/users/' + editorUser.id, adminToken, {
        method: 'PATCH',
        body: JSON.stringify(invalidPatch)
      });
      assert.equal(invalidPatchRes.status, 422);
    }
    const malformedUserId = await apiJson('/api/v1/users/' + editorUser.id + 'junk', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: userBeforeInvalidPatch.json.version, full_name: 'Changed' })
    });
    assert.equal(malformedUserId.status, 422);
    const unchangedUser = await apiJson('/api/v1/users/' + editorUser.id, adminToken);
    assert.equal(unchangedUser.json.full_name, userBeforeInvalidPatch.json.full_name);
    assert.equal(unchangedUser.json.role, userBeforeInvalidPatch.json.role);
    assert.equal(unchangedUser.json.is_active, userBeforeInvalidPatch.json.is_active);
    assert.equal(unchangedUser.json.version, userBeforeInvalidPatch.json.version);

    const editorLogin1 = await login('editor.test@example.com', 'EditorPassword123!', { 'X-Real-IP': '198.51.100.20' });
    assert.equal(editorLogin1.status, 200);
    const oldEditorToken = editorLogin1.json.access_token as string;

    // Disable editor -> old token must be rejected immediately
    const disableRes = await apiJson(`/api/v1/users/${editorUser.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: editorUser.version, is_active: false })
    });
    assert.equal(disableRes.status, 200);
    const disabledCheck = await apiJson('/api/v1/auth/me', oldEditorToken);
    assert.equal(disabledCheck.status, 401);

    // Re-enable editor -> old token must STILL remain revoked (token_version incremented again)
    const enableRes = await apiJson(`/api/v1/users/${editorUser.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: disableRes.json.version, is_active: true })
    });
    assert.equal(enableRes.status, 200);
    const oldTokenAfterEnable = await apiJson('/api/v1/auth/me', oldEditorToken);
    assert.equal(oldTokenAfterEnable.status, 401);

    // Fresh login works + password change revokes previous token
    const editorLogin2 = await login('editor.test@example.com', 'EditorPassword123!', { 'X-Real-IP': '198.51.100.21' });
    assert.equal(editorLogin2.status, 200);
    const freshEditorToken = editorLogin2.json.access_token as string;

    const pwChange = await apiJson('/api/v1/auth/change-password', freshEditorToken, {
      method: 'POST',
      body: JSON.stringify({ current_password: 'EditorPassword123!', new_password: 'NewEditorPassword456!' })
    });
    assert.equal(pwChange.status, 200);
    const afterPwTokenCheck = await apiJson('/api/v1/auth/me', freshEditorToken);
    assert.equal(afterPwTokenCheck.status, 401);

    const editorLogin3 = await login('editor.test@example.com', 'NewEditorPassword456!', { 'X-Real-IP': '198.51.100.22' });
    assert.equal(editorLogin3.status, 200);
    const editorToken = editorLogin3.json.access_token as string;

    const viewerLogin = await login('viewer.test@example.com', 'ViewerPassword123!', { 'X-Real-IP': '198.51.100.23' });
    assert.equal(viewerLogin.status, 200);

    // 4. Spoofed proxy headers cannot create a separate rate-limit identity.
    const beforeLimit = await login('admin.test@example.com', 'wrong-pass', {
      'X-Real-IP': '198.51.100.77',
      'X-Forwarded-For': '203.0.113.1'
    });
    assert.equal(beforeLimit.status, 401);
    const spoofedIp = await login('admin.test@example.com', 'wrong-pass', {
      'X-Real-IP': '198.51.100.88',
      'X-Forwarded-For': '203.0.113.2'
    });
    assert.equal(spoofedIp.status, 429);
    assert.ok(Number(spoofedIp.headers.get('retry-after')) >= 1);
    console.log('✓ 4. Login rate limit ignores caller-supplied proxy IP headers');

    const viewerToken = viewerLogin.json.access_token as string;
    console.log('✓ 5. User validation, disable/re-enable token revocation & password change revocation');

    // 6. RBAC matrix across admin / editor / viewer
    for (const restrictedPath of [
      '/api/v1/users',
      '/api/v1/audit-events',
      '/api/v1/audit-events/export',
      '/api/v1/system/backup',
      '/api/v1/system/telemetry',
      '/api/v1/system/recovery-drills',
      '/api/v1/system/backup/snapshots'
    ]) {
      assert.equal((await apiJson(restrictedPath, viewerToken)).status, 403, `viewer GET ${restrictedPath}`);
      assert.equal((await apiJson(restrictedPath, editorToken)).status, 403, `editor GET ${restrictedPath}`);
    }
    assert.equal((await apiJson('/api/v1/departments', viewerToken)).status, 403);
    assert.equal((await apiJson('/api/v1/employees', viewerToken)).status, 403);
    assert.equal((await apiJson('/api/v1/departments', editorToken)).status, 200);
    assert.equal((await apiJson('/api/v1/employees', editorToken)).status, 200);

    const departmentBefore = await apiJson('/api/v1/departments', adminToken);
    assert.equal(departmentBefore.status, 200);
    const department = departmentBefore.json[0];
    assert.ok(department, 'Expected a seeded department for validation tests');
    for (const invalidField of [
      { name: 123 },
      { name: null },
      { code: false },
      { code: { value: 'BAD' } }
    ]) {
      const invalidUpdate = await apiJson(`/api/v1/departments/${department.id}`, adminToken, {
        method: 'PATCH',
        body: JSON.stringify({ expected_version: department.version, ...invalidField })
      });
      assert.equal(invalidUpdate.status, 422, 'Department updates must reject non-string fields');
    }
    const departmentAfter = await apiJson('/api/v1/departments', adminToken);
    assert.deepEqual(departmentAfter.json[0], department, 'Rejected department updates must not mutate persisted data');

    const invalidAssetCreateCases = [
      { manufacturer: 42 },
      { model: { value: 'Injected' } },
      { serial_number: false },
      { assigned_to: ['user'] },
      { status: 123 }
    ];
    for (const [index, invalidField] of invalidAssetCreateCases.entries()) {
      const invalidAsset = await apiJson('/api/v1/assets', editorToken, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Invalid asset',
          asset_tag: `INVALID-ASSET-${index}`,
          category: 'Компьютер',
          ...invalidField
        })
      });
      assert.equal(invalidAsset.status, 422, 'Asset creation must reject invalid field types');
    }
    const assetCreate = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Strict API asset', asset_tag: 'STRICT-ASSET-1', category: 'Компьютер' })
    });
    assert.equal(assetCreate.status, 201);
    const assetBeforeInvalidPatch = assetCreate.json;
    for (const invalidField of [
      { name: 123 },
      { asset_tag: { value: 'BAD' } },
      { category: false },
      { manufacturer: 12 },
      { model: [] },
      { serial_number: {} },
      { assigned_to: true },
      { status: 'unknown' }
    ]) {
      const rejected = await apiJson(`/api/v1/assets/${assetBeforeInvalidPatch.id}`, editorToken, {
        method: 'PATCH',
        body: JSON.stringify({ expected_version: assetBeforeInvalidPatch.version, ...invalidField })
      });
      assert.equal(rejected.status, 422, 'Asset updates must reject invalid field types or values');
    }
    const assetAfterInvalidPatch = await apiJson(`/api/v1/assets/${assetBeforeInvalidPatch.id}`, editorToken);
    assert.deepEqual(assetAfterInvalidPatch.json, assetBeforeInvalidPatch, 'Rejected asset updates must not mutate the asset');
    console.log('✓ Strict asset create/update validation rejects coercion and preserves records');
    assert.equal(
      (await apiJson('/api/v1/assets', viewerToken, {
        method: 'POST',
        body: JSON.stringify({ name: 'Blocked', asset_tag: 'BLK-01', category: 'Компьютер' })
      })).status,
      403
    );
    console.log('✓ 6. RBAC matrix enforced for admin, editor & viewer');

    // Employee endpoints reject coercible non-string values and non-boolean flags.
    const invalidEmployeeCreate = await apiJson('/api/v1/employees', editorToken, {
      method: 'POST',
      body: JSON.stringify({
        employee_number: 'EMP-INVALID-1',
        full_name: 'Invalid Employee',
        department_id: '1',
        email: 123
      })
    });
    assert.equal(invalidEmployeeCreate.status, 422);

    const employeeCreate = await apiJson('/api/v1/employees', editorToken, {
      method: 'POST',
      body: JSON.stringify({
        employee_number: 'EMP-STRICT-1',
        full_name: 'Strict Validation Employee',
        department_id: null,
        email: 'strict@example.test',
        job_title: 'Operator',
        phone: null
      })
    });
    assert.equal(employeeCreate.status, 201);
    assert.equal(employeeCreate.json.is_active, true);

    const invalidEmployeePatch = await apiJson(`/api/v1/employees/${employeeCreate.json.id}`, editorToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: 1, is_active: 'false' })
    });
    assert.equal(invalidEmployeePatch.status, 422);
    const invalidEmployeeTextPatch = await apiJson(`/api/v1/employees/${employeeCreate.json.id}`, editorToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: 1, full_name: { value: 'Injected' } })
    });
    assert.equal(invalidEmployeeTextPatch.status, 422);

    const employeeAfterRejectedPatches = await apiJson('/api/v1/employees', editorToken);
    const unchangedEmployee = employeeAfterRejectedPatches.json.find((item: any) => item.id === employeeCreate.json.id);
    assert.equal(unchangedEmployee.is_active, true);
    assert.equal(unchangedEmployee.full_name, 'Strict Validation Employee');

    const employeePatch = await apiJson(`/api/v1/employees/${employeeCreate.json.id}`, editorToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: 1, is_active: false, job_title: null })
    });
    assert.equal(employeePatch.status, 200);
    assert.equal(employeePatch.json.is_active, false);
    assert.equal(employeePatch.json.job_title, null);
    console.log('✓ 6a. Employee API strict JSON type validation & no mutation on rejected input');

    // 7. Assets CRUD, validation, optimistic locking & atomic bulk update
    const assetA = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Test Server A', asset_tag: 'TST-SRV-01', category: 'Сервер', status: 'active' })
    });
    assert.equal(assetA.status, 201);
    const assetB = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Test Switch B', asset_tag: 'TST-SW-02', category: 'Сеть', status: 'active' })
    });
    assert.equal(assetB.status, 201);

    const dupAsset = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Dup Tag', asset_tag: 'tst-srv-01', category: 'Сервер' })
    });
    assert.equal(dupAsset.status, 409);

    // Atomic bulk failure when second asset has stale version -> first asset MUST remain unchanged
    const atomicFail = await apiJson('/api/v1/assets/bulk', editorToken, {
      method: 'PATCH',
      body: JSON.stringify({
        asset_ids: [assetA.json.id, assetB.json.id],
        versions: { [assetA.json.id]: assetA.json.version, [assetB.json.id]: 999 },
        status: 'in_repair'
      })
    });
    assert.equal(atomicFail.status, 409);
    const checkAssetA = await apiJson(`/api/v1/assets/${assetA.json.id}`, editorToken);
    assert.equal(checkAssetA.json.status, 'active');
    assert.equal(checkAssetA.json.version, assetA.json.version);

    // Missing ID in bulk -> 404
    const bulkMissing = await apiJson('/api/v1/assets/bulk', editorToken, {
      method: 'PATCH',
      body: JSON.stringify({
        asset_ids: [assetA.json.id, 999999],
        versions: { [assetA.json.id]: assetA.json.version, 999999: 1 },
        status: 'in_repair'
      })
    });
    assert.equal(bulkMissing.status, 404);

    // Reject coercive values, unknown fields and mismatched version maps without mutation.
    for (const invalidPayload of [
      { asset_ids: [assetA.json.id], versions: { [assetA.json.id]: assetA.json.version }, assigned_to: 123 },
      { asset_ids: [assetA.json.id], versions: { [assetA.json.id]: assetA.json.version }, assigned_to: {} },
      { asset_ids: [assetA.json.id], versions: { [assetA.json.id]: assetA.json.version }, status: 'active', unexpected: true },
      { asset_ids: [assetA.json.id], versions: { [assetA.json.id]: assetA.json.version, 999999: 1 }, status: 'active' },
      { asset_ids: [assetA.json.id], versions: { [assetA.json.id]: 1.5 }, status: 'active' },
      { asset_ids: [assetA.json.id], versions: { [assetA.json.id]: assetA.json.version }, assigned_to: 'x'.repeat(121) }
    ]) {
      const invalidBulk = await apiJson('/api/v1/assets/bulk', editorToken, {
        method: 'PATCH',
        body: JSON.stringify(invalidPayload)
      });
      assert.equal(invalidBulk.status, 422);
    }
    const assetAfterInvalidBulk = await apiJson(`/api/v1/assets/${assetA.json.id}`, editorToken);
    assert.equal(assetAfterInvalidBulk.json.status, 'active');
    assert.equal(assetAfterInvalidBulk.json.version, assetA.json.version);
    assert.equal(assetAfterInvalidBulk.json.assigned_to, null);

    // A durable-write failure must roll back every asset mutation and every bulk audit event.
    const bulkDbFile = path.join(tmpDataDir, 'ecc_store.json');
    const beforeFailedBulk = fs.readFileSync(bulkDbFile, 'utf-8');
    fs.writeFileSync(path.join(tmpDataDir, 'fail-next-db-rename'), 'fail bulk commit', { flag: 'wx' });
    const failedBulkCommit = await apiJson('/api/v1/assets/bulk', editorToken, {
      method: 'PATCH',
      body: JSON.stringify({
        asset_ids: [assetA.json.id, assetB.json.id],
        versions: { [assetA.json.id]: assetA.json.version, [assetB.json.id]: assetB.json.version },
        status: 'in_repair',
        assigned_to: 'ИТ-служба'
      })
    });
    assert.equal(failedBulkCommit.status, 500, 'Bulk update must report a failed durable commit.');
    assert.equal(fs.readFileSync(bulkDbFile, 'utf-8'), beforeFailedBulk,
      'Failed bulk update must leave the durable database snapshot unchanged.');
    const bulkAfterFailureA = await apiJson(`/api/v1/assets/${assetA.json.id}`, editorToken);
    const bulkAfterFailureB = await apiJson(`/api/v1/assets/${assetB.json.id}`, editorToken);
    assert.equal(bulkAfterFailureA.json.status, 'active');
    assert.equal(bulkAfterFailureB.json.status, 'active');
    assert.equal(bulkAfterFailureA.json.version, assetA.json.version);
    assert.equal(bulkAfterFailureB.json.version, assetB.json.version);
    assert.equal(bulkAfterFailureA.json.assigned_to, null);
    assert.equal(bulkAfterFailureB.json.assigned_to, null);
    const bulkDbAfterFailure = JSON.parse(fs.readFileSync(bulkDbFile, 'utf-8'));
    assert.equal(bulkDbAfterFailure.auditEvents.some((event: any) =>
      event.action === 'asset.updated' && event.details?.source === 'bulk' &&
      [assetA.json.id, assetB.json.id].includes(Number(event.entity_id))
    ), false, 'Failed bulk update must not persist orphan audit events.');

    // Valid bulk update also verifies that a retry succeeds after the storage failure.
    const bulkOk = await apiJson('/api/v1/assets/bulk', editorToken, {
      method: 'PATCH',
      body: JSON.stringify({
        asset_ids: [assetA.json.id, assetB.json.id],
        versions: { [assetA.json.id]: assetA.json.version, [assetB.json.id]: assetB.json.version },
        status: 'in_repair',
        assigned_to: 'ИТ-служба'
      })
    });
    assert.equal(bulkOk.status, 200);
    assert.equal(bulkOk.json.updated, 2);
    assert.equal(bulkOk.json.assets[0].version, assetA.json.version + 1);

    // Repeating same bulk payload (no-op) must NOT increment version
    const bulkNoop = await apiJson('/api/v1/assets/bulk', editorToken, {
      method: 'PATCH',
      body: JSON.stringify({
        asset_ids: [assetA.json.id, assetB.json.id],
        versions: {
          [assetA.json.id]: bulkOk.json.assets[0].version,
          [assetB.json.id]: bulkOk.json.assets[1].version
        },
        status: 'in_repair',
        assigned_to: 'ИТ-служба'
      })
    });
    assert.equal(bulkNoop.status, 200);
    assert.equal(bulkNoop.json.updated, 0);
    assert.equal(bulkNoop.json.assets[0].version, assetA.json.version + 1);
    console.log('✓ 7. Optimistic locking & atomic bulk asset updates');

    // 8. CSV import & formula neutralization on asset + audit CSV export
    const csvPayload = [
      'name,asset_tag,category,status',
      '"=HYPERLINK(""http://evil.local"")",TST-CSV-01,Компьютер,active',
      '"+SUM(1,2)",TST-CSV-02,Компьютер,active'
    ].join('\n');
    const csvForm = new FormData();
    csvForm.append('file', new Blob([csvPayload], { type: 'text/csv' }), 'import.csv');
    const importRes = await apiJson('/api/v1/assets/import', editorToken, {
      method: 'POST',
      body: csvForm
    });
    assert.equal(importRes.status, 200);

    assert.equal(importRes.json.created, 2);

    // CSV parser preserves commas, escaped quotes and embedded newlines.
    const complexCsv = [
      'name,asset_tag,category,manufacturer',
      '"Workstation, east","TST-CSV-COMPLEX-01",Computer,"ACME ""Labs"""',
      '"Multiline',
      'asset name",TST-CSV-COMPLEX-02,Computer,ACME'
    ].join('\r\n');
    const complexForm = new FormData();
    complexForm.append('file', new Blob([complexCsv], { type: 'text/csv' }), 'complex.csv');
    const complexImport = await apiJson('/api/v1/assets/import', editorToken, {
      method: 'POST', body: complexForm
    });
    assert.equal(complexImport.status, 200);
    assert.equal(complexImport.json.created, 2);
    const complexAssets = await apiJson('/api/v1/assets?search=TST-CSV-COMPLEX', editorToken);
    assert.equal(complexAssets.json.length, 2);
    assert.equal(complexAssets.json.find((asset: any) => asset.asset_tag === 'TST-CSV-COMPLEX-01').name, 'Workstation, east');
    assert.equal(complexAssets.json.find((asset: any) => asset.asset_tag === 'TST-CSV-COMPLEX-01').manufacturer, 'ACME "Labs"');
    assert.equal(complexAssets.json.find((asset: any) => asset.asset_tag === 'TST-CSV-COMPLEX-02').name, 'Multiline\r\nasset name');

    // Reject malformed quoting, duplicate/unknown headers and mismatched row widths.
    for (const invalidCsv of [
      'name,asset_tag\n"unterminated,TST-CSV-BAD-01',
      'name,name,asset_tag\nfirst,second,TST-CSV-BAD-02',
      'name,asset_tag,unexpected\nBad,TST-CSV-BAD-03,value',
      'name,asset_tag\nOnly one cell'
    ]) {
      const badForm = new FormData();
      badForm.append('file', new Blob([invalidCsv], { type: 'text/csv' }), 'invalid.csv');
      const badImport = await apiJson('/api/v1/assets/import', editorToken, {
        method: 'POST', body: badForm
      });
      assert.equal(badImport.status, 422);
    }

    const longFieldForm = new FormData();
    longFieldForm.append('file', new Blob([
      'name,asset_tag\n' + 'x'.repeat(121) + ',TST-CSV-LONG-01'
    ], { type: 'text/csv' }), 'long.csv');
    const longFieldImport = await apiJson('/api/v1/assets/import', editorToken, {
      method: 'POST', body: longFieldForm
    });
    assert.equal(longFieldImport.status, 200);
    assert.equal(longFieldImport.json.created, 0);
    assert.equal(longFieldImport.json.errors.length, 1);


    const exportAssetsRes = await fetch(`${BASE_URL}/api/v1/assets/export`, {
      headers: { Authorization: `Bearer ${viewerToken}` }
    });
    assert.equal(exportAssetsRes.status, 200);
    const exportedAssetsCsv = await exportAssetsRes.text();
    assert.ok(exportedAssetsCsv.includes(`"'=HYPERLINK`), 'Asset CSV export must neutralize =formula');
    assert.ok(exportedAssetsCsv.includes(`"'+SUM(1,2)"`), 'Asset CSV export must neutralize +formula');

    const auditCsvRes = await fetch(`${BASE_URL}/api/v1/audit-events/export?entity_type=asset`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(auditCsvRes.status, 200);
    const auditCsvBuf = Buffer.from(await auditCsvRes.arrayBuffer());
    assert.equal(auditCsvBuf[0], 0xef, 'Audit CSV must start with UTF-8 BOM byte 0xEF');
    assert.equal(auditCsvBuf[1], 0xbb, 'Audit CSV must start with UTF-8 BOM byte 0xBB');
    assert.equal(auditCsvBuf[2], 0xbf, 'Audit CSV must start with UTF-8 BOM byte 0xBF');
    const auditCsvText = auditCsvBuf.subarray(3).toString('utf-8');
    assert.ok(auditCsvText.startsWith('id,created_at'), 'Audit CSV header mismatch');
    console.log('✓ 8. CSV import, spreadsheet formula neutralization & audit CSV export');

    // Strict maintenance request input validation: reject coercion and invalid enums before mutation.
    for (const invalidBody of [
      { asset_id: String(assetA.json.id), title: 'Bad asset id', description: 'Should reject string id' },
      { asset_id: assetA.json.id, title: 'Bad priority', description: 'Should reject priority', priority: 'critical' },
      { asset_id: assetA.json.id, title: 123, description: 'Should reject non-string title' }
    ]) {
      const invalid = await apiJson('/api/v1/maintenance-requests', editorToken, {
        method: 'POST', body: JSON.stringify(invalidBody)
      });
      assert.equal(invalid.status, 422);
    }
    const validationMaint = await apiJson('/api/v1/maintenance-requests', editorToken, {
      method: 'POST',
      body: JSON.stringify({ asset_id: assetA.json.id, title: 'Validation baseline', description: 'Must remain unchanged' })
    });
    assert.equal(validationMaint.status, 201);
    for (const invalidPatch of [
      { expected_version: validationMaint.json.version, title: 123 },
      { expected_version: validationMaint.json.version, priority: 'critical' },
      { expected_version: validationMaint.json.version, status: 'pending' },
      { expected_version: validationMaint.json.version, assigned_to_user_id: '1' }
    ]) {
      const invalid = await apiJson(`/api/v1/maintenance-requests/${validationMaint.json.id}`, editorToken, {
        method: 'PATCH', body: JSON.stringify(invalidPatch)
      });
      assert.equal(invalid.status, 422);
    }
    const afterMaintValidation = await apiJson(`/api/v1/maintenance-requests/${validationMaint.json.id}`, editorToken);
    assert.deepEqual(afterMaintValidation.json, validationMaint.json, 'Rejected maintenance updates must not mutate the record.');
    await apiJson(`/api/v1/maintenance-requests/${validationMaint.json.id}`, editorToken, { method: 'DELETE' });

    // 9. Maintenance privacy for viewer, priority/status updates, and asset delete protection (409)
    const adminMaint = await apiJson('/api/v1/maintenance-requests', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        asset_id: assetA.json.id,
        title: 'Admin private maintenance',
        description: 'Replace RAID battery',
        priority: 'high'
      })
    });
    assert.equal(adminMaint.status, 201);

    const viewerMaint = await apiJson('/api/v1/maintenance-requests', viewerToken, {
      method: 'POST',
      body: JSON.stringify({
        asset_id: assetB.json.id,
        title: 'Viewer maintenance ticket',
        description: 'Port flickering',
        priority: 'normal'
      })
    });
    assert.equal(viewerMaint.status, 201);

    const viewerMaintList = await apiJson('/api/v1/maintenance-requests', viewerToken);
    assert.equal(viewerMaintList.status, 200);
    assert.equal(viewerMaintList.json.some((m: any) => m.id === adminMaint.json.id), false);
    assert.equal(viewerMaintList.json.some((m: any) => m.id === viewerMaint.json.id), true);
    assert.equal((await apiJson(`/api/v1/maintenance-requests/${adminMaint.json.id}`, viewerToken)).status, 404);

    // Editor can change priority + status to resolved
    const maintPatch = await apiJson(`/api/v1/maintenance-requests/${adminMaint.json.id}`, editorToken, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: adminMaint.json.version, priority: 'urgent', status: 'resolved' })
    });
    assert.equal(maintPatch.status, 200);
    assert.equal(maintPatch.json.priority, 'urgent');
    assert.ok(maintPatch.json.resolved_at);

    // Asset referenced by maintenance cannot be deleted (409)
    const blockedDelete = await apiJson(`/api/v1/assets/${assetA.json.id}`, editorToken, { method: 'DELETE' });
    assert.equal(blockedDelete.status, 409);

    // Delete maintenance then delete asset cleanly
    assert.equal((await apiJson(`/api/v1/maintenance-requests/${adminMaint.json.id}`, editorToken, { method: 'DELETE' })).status, 204);
    assert.equal((await apiJson(`/api/v1/assets/${assetA.json.id}`, editorToken, { method: 'DELETE' })).status, 204);
    console.log('✓ 9. Maintenance viewer isolation, priority/status workflow & 409 delete guard');

    // Strict software license field validation for create/update endpoints.
    for (const invalidBody of [
      { name: 123, license_type: 'subscription', seats_total: 5 },
      { name: 'Bad type', license_type: 'unknown', seats_total: 5 },
      { name: 'Bad seats', license_type: 'subscription', seats_total: '5' },
      { name: 'Bad publisher', license_type: 'subscription', seats_total: 5, publisher: false },
      { name: 'Bad status', license_type: 'subscription', seats_total: 5, status: 'enabled' },
      { name: 'Bad date', license_type: 'subscription', seats_total: 5, purchased_at: 'yesterday' }
    ]) {
      const invalid = await apiJson('/api/v1/software-licenses', editorToken, {
        method: 'POST', body: JSON.stringify(invalidBody)
      });
      assert.equal(invalid.status, 422);
    }
    const licenseBeforeInvalidPatch = await apiJson('/api/v1/software-licenses/1', editorToken);
    assert.equal(licenseBeforeInvalidPatch.status, 200);
    for (const invalidPatch of [
      { expected_version: licenseBeforeInvalidPatch.json.record_version, seats_total: '99' },
      { expected_version: licenseBeforeInvalidPatch.json.record_version, name: {} },
      { expected_version: licenseBeforeInvalidPatch.json.record_version, license_type: 'trial' },
      { expected_version: licenseBeforeInvalidPatch.json.record_version, status: 'enabled' },
      { expected_version: licenseBeforeInvalidPatch.json.record_version, notes: false }
    ]) {
      const invalid = await apiJson('/api/v1/software-licenses/1', editorToken, {
        method: 'PATCH', body: JSON.stringify(invalidPatch)
      });
      assert.equal(invalid.status, 422);
    }
    const licenseAfterInvalidPatch = await apiJson('/api/v1/software-licenses/1', editorToken);
    assert.deepEqual(licenseAfterInvalidPatch.json, licenseBeforeInvalidPatch.json,
      'Rejected software license updates must not mutate the record.');

    // 10. Software license validation & search filter
    const badSeats = await apiJson('/api/v1/software-licenses', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Bad Lic', license_type: 'subscription', seats_total: 5, seats_used: 10 })
    });
    assert.equal(badSeats.status, 422);

    const badDates = await apiJson('/api/v1/software-licenses', editorToken, {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bad Dates Lic',
        license_type: 'subscription',
        seats_total: 5,
        purchased_at: '2026-10-01',
        expires_at: '2026-01-01'
      })
    });
    assert.equal(badDates.status, 422);
    console.log('✓ 10. Software license seat/date boundary validation');

    // 11. Backup SHA-256 export, dry-run verify, tampered rejection, snapshots & retention (limit=2)
    const backupRes = await fetch(`${BASE_URL}/api/v1/system/backup`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(backupRes.status, 200);
    const backupHeaderDigest = backupRes.headers.get('x-ecc-backup-sha256');
    assert.ok(backupHeaderDigest && backupHeaderDigest.length === 64);
    const backupJson = await backupRes.json();
    assert.equal(backupJson.integrity?.algorithm, 'sha256');
    assert.equal(backupJson.integrity?.digest, backupHeaderDigest);

    const verifyOk = await apiJson('/api/v1/system/backup/verify', adminToken, {
      method: 'POST',
      body: JSON.stringify(backupJson)
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.json.valid, true);
    assert.equal(verifyOk.json.checksum_status, 'verified');

    const tampered = structuredClone(backupJson);
    tampered.assets = [];
    const verifyTampered = await apiJson('/api/v1/system/backup/verify', adminToken, {
      method: 'POST',
      body: JSON.stringify(tampered)
    });
    assert.equal(verifyTampered.status, 422);

    const restoreTampered = await apiJson('/api/v1/system/restore', adminToken, {
      method: 'POST',
      body: JSON.stringify(tampered)
    });
    assert.equal(restoreTampered.status, 422);

    const checksumMissing = structuredClone(backupJson);
    delete checksumMissing.integrity;
    const verifyMissingChecksum = await apiJson('/api/v1/system/backup/verify', adminToken, {
      method: 'POST',
      body: JSON.stringify(checksumMissing)
    });
    assert.equal(verifyMissingChecksum.status, 422, 'Backup verification must reject files without a checksum.');
    const restoreMissingChecksum = await apiJson('/api/v1/system/restore', adminToken, {
      method: 'POST',
      body: JSON.stringify(checksumMissing)
    });
    assert.equal(restoreMissingChecksum.status, 422, 'Restore must never accept a backup without a checksum.');

    const postBackupAsset = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Must Be Removed By Restore', asset_tag: 'TST-RESTORE-01', category: 'Test' })
    });
    assert.equal(postBackupAsset.status, 201);
    // Simulate a durable-write failure during restore. The business data and audit event
    // must both roll back to the exact previously committed database snapshot.
    const beforeFailedRestore = fs.readFileSync(path.join(tmpDataDir, 'ecc_store.json'), 'utf-8');
    fs.writeFileSync(path.join(tmpDataDir, 'fail-next-db-rename'), 'fail', { flag: 'wx' });
    const failedRestore = await apiJson('/api/v1/system/restore', adminToken, {
      method: 'POST',
      body: JSON.stringify(backupJson)
    });
    assert.equal(failedRestore.status, 500, 'Restore must report persistence failure.');
    assert.equal(fs.readFileSync(path.join(tmpDataDir, 'ecc_store.json'), 'utf-8'), beforeFailedRestore,
      'Failed restore must leave the durable database snapshot unchanged.');
    const afterFailedRestoreAssets = await apiJson('/api/v1/assets', editorToken);
    assert.equal(afterFailedRestoreAssets.json.some((asset: any) => asset.asset_tag === 'TST-RESTORE-01'), true,
      'Failed restore must roll back restored business data in memory.');
    const afterFailedRestoreDb = JSON.parse(fs.readFileSync(path.join(tmpDataDir, 'ecc_store.json'), 'utf-8'));
    assert.equal(afterFailedRestoreDb.auditEvents.some((event: any) => event.action === 'system.restore'), false,
      'Failed restore must not leave a restore audit event without the restored data.');

    const validRestore = await apiJson('/api/v1/system/restore', adminToken, {
      method: 'POST',
      body: JSON.stringify(backupJson)
    });
    assert.equal(validRestore.status, 200, 'A verified backup must restore successfully.');
    const afterRestoreAssets = await apiJson('/api/v1/assets', editorToken);
    assert.equal(afterRestoreAssets.json.some((asset: any) => asset.asset_tag === 'TST-RESTORE-01'), false,
      'Restore must replace the organization data with the verified backup snapshot.');

    // Create 3 snapshots with retention limit 2 -> only 2 newest remain
    const snap1 = await apiJson('/api/v1/system/backup/snapshots', adminToken, { method: 'POST' });
    assert.equal(snap1.status, 201);
    await sleep(15);
    const snap2 = await apiJson('/api/v1/system/backup/snapshots', adminToken, { method: 'POST' });
    assert.equal(snap2.status, 201);
    await sleep(15);
    const snap3 = await apiJson('/api/v1/system/backup/snapshots', adminToken, { method: 'POST' });
    assert.equal(snap3.status, 201);

    const snapsList = await apiJson('/api/v1/system/backup/snapshots', adminToken);
    assert.equal(snapsList.status, 200);
    assert.equal(snapsList.json.length, 2);
    assert.equal(snapsList.json[0].integrity_status, 'verified');
    const backupsDir = path.join(tmpDataDir, 'backups');
    assert.equal(fs.statSync(backupsDir).mode & 0o777, 0o700, 'Backup directory must be private (0700).');
    const latestSnapshotPath = path.join(backupsDir, snapsList.json[0].filename);
    assert.equal(fs.statSync(latestSnapshotPath).mode & 0o777, 0o600, 'Snapshot must be private (0600).');
    assert.equal(fs.statSync(`${latestSnapshotPath}.sha256`).mode & 0o777, 0o600, 'Checksum sidecar must be private (0600).');

    const snapDownload = await fetch(`${BASE_URL}/api/v1/system/backup/snapshots/${encodeURIComponent(snapsList.json[0].filename)}/download`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(snapDownload.status, 200);
    console.log('✓ 11. SHA-256 backup export, dry-run verify, tamper rejection & snapshot retention rotation');

    // 12. Recovery Drill Report (PR #96 parity)
    const drillBadTz = await apiJson('/api/v1/system/recovery-drills', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        backup_reference: snapsList.json[0].filename,
        incident_at: '2026-11-24T06:10:00',
        restore_completed_at: '2026-11-24T06:18:00Z'
      })
    });
    assert.equal(drillBadTz.status, 422);

    const drillMissingLastCommitted = await apiJson('/api/v1/system/recovery-drills', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        backup_reference: snapsList.json[0].filename,
        incident_at: '2026-11-24T06:10:00Z',
        restore_completed_at: '2026-11-24T06:18:00Z',
        rpo_target_seconds: 300
      })
    });
    assert.equal(drillMissingLastCommitted.status, 422);

    const drillOk = await apiJson('/api/v1/system/recovery-drills', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        backup_reference: snapsList.json[0].filename,
        incident_at: '2026-11-24T06:10:00Z',
        restore_started_at: '2026-11-24T06:12:00Z',
        restore_completed_at: '2026-11-24T06:18:00Z',
        last_committed_at: '2026-11-24T06:07:00Z',
        rto_target_seconds: 900,
        rpo_target_seconds: 300
      })
    });
    assert.equal(drillOk.status, 201);
    assert.equal(drillOk.json.measurements_seconds.observed_rto, 480);
    assert.equal(drillOk.json.measurements_seconds.restore_execution, 360);
    assert.equal(drillOk.json.measurements_seconds.observed_rpo, 180);
    assert.equal(drillOk.json.assessment, 'within_targets');

    const drillDownload = await apiJson(`/api/v1/system/recovery-drills/${drillOk.json.id}/download`, adminToken);
    assert.equal(drillDownload.status, 200);
    assert.equal(drillDownload.json.organization_id, undefined);
    console.log('✓ 12. Measured recovery drill validation, RTO/RPO calculations & export');

    // 13. System telemetry & readiness checks
    const telemetry = await apiJson('/api/v1/system/telemetry', adminToken);
    assert.equal(telemetry.status, 200);
    assert.equal(typeof telemetry.json.requests.avg_duration_ms, 'number');
    assert.equal(typeof telemetry.json.requests.p95_duration_ms, 'number');
    assert.equal(telemetry.json.backup_readiness.local_snapshots_count, 2);
    assert.equal(telemetry.json.backup_readiness.last_drill_assessment, 'within_targets');
    assert.equal(telemetry.json.readiness_checks.length, 7);
    assert.equal(telemetry.json.readiness_checks.find((c: any) => c.id === 'secret_key')?.status, 'pass');
    assert.equal(telemetry.json.readiness_checks.find((c: any) => c.id === 'license_signing_key')?.status, 'pass');
    assert.equal(telemetry.json.readiness_checks.find((c: any) => c.id === 'backup_retention')?.status, 'pass');
    assert.equal(telemetry.json.readiness_checks.find((c: any) => c.id === 'recovery_drill')?.status, 'pass');
    console.log('✓ 13. System telemetry, latency percentiles & operational readiness checks');

    // 14. Commercial Edition boundaries, offline ECC1 activation, quotas, SLA report & sanitized support bundle
    const communityEdition = await apiJson('/api/v1/system/edition', viewerToken);
    assert.equal(communityEdition.status, 200);
    assert.equal(communityEdition.json.edition, 'community');
    assert.equal(communityEdition.json.limits.max_assets, 250);

    // Community gates must block Enterprise endpoints (403), and non-admins cannot view /system/license
    assert.equal((await apiJson('/api/v1/system/license', editorToken)).status, 403);
    assert.equal((await apiJson('/api/v1/enterprise/sla-report', adminToken)).status, 403);
    assert.equal((await apiJson('/api/v1/enterprise/support-bundle', adminToken)).status, 403);

    // Invalid / expired / wrong-org offline keys must be rejected (422)
    assert.equal(
      (await apiJson('/api/v1/system/license/activate', adminToken, {
        method: 'POST',
        body: JSON.stringify({ license_key: 'ECC1.broken.signature' })
      })).status,
      422
    );

    const expiredKey = signOfflineLicenseToken({
      schema_version: 1,
      license_id: 'LIC-EXP-01',
      edition: 'enterprise',
      customer_name: 'Expired Co',
      organization_name: 'Default Organization',
      issued_at: '2024-01-01T00:00:00Z',
      expires_at: '2025-01-01T00:00:00Z'
    }, TEST_LICENSE_SIGNING_KEY);
    assert.equal(
      (await apiJson('/api/v1/system/license/activate', adminToken, {
        method: 'POST',
        body: JSON.stringify({ license_key: expiredKey })
      })).status,
      422
    );

    const wrongOrgKey = signOfflineLicenseToken({
      schema_version: 1,
      license_id: 'LIC-ORG-99',
      edition: 'enterprise',
      customer_name: 'Other Org',
      organization_name: 'Another Company LLC',
      issued_at: new Date(Date.now() - 86400000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400000).toISOString()
    }, TEST_LICENSE_SIGNING_KEY);
    assert.equal(
      (await apiJson('/api/v1/system/license/activate', adminToken, {
        method: 'POST',
        body: JSON.stringify({ license_key: wrongOrgKey })
      })).status,
      422
    );

    // Activate tight Professional quota (current assets + 1) to verify quota enforcement
    const currentAssetUsage = communityEdition.json.usage.assets as number;
    const tightProKey = signOfflineLicenseToken({
      schema_version: 1,
      license_id: 'LIC-PRO-QUOTA',
      edition: 'professional',
      customer_name: 'Pilot Pro Customer',
      organization_name: 'Default Organization',
      issued_at: new Date(Date.now() - 86400000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      max_assets: currentAssetUsage + 1
    }, TEST_LICENSE_SIGNING_KEY);
    const proAct = await apiJson('/api/v1/system/license/activate', adminToken, {
      method: 'POST',
      body: JSON.stringify({ license_key: tightProKey })
    });
    assert.equal(proAct.status, 200);
    assert.equal(proAct.json.edition, 'professional');
    assert.equal(proAct.json.limits.max_assets, currentAssetUsage + 1);

    const withinQuotaAsset = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Within Quota Asset', asset_tag: 'TST-QUOTA-1', category: 'Компьютер' })
    });
    assert.equal(withinQuotaAsset.status, 201);

    const overQuotaAsset = await apiJson('/api/v1/assets', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Over Quota Asset', asset_tag: 'TST-QUOTA-2', category: 'Компьютер' })
    });
    assert.equal(overQuotaAsset.status, 403);
    assert.equal(overQuotaAsset.json.code, 'edition_quota_exceeded');

    // Upgrade to unlimited Enterprise license and verify SLA report (JSON + CSV) & sanitized Support Bundle
    const enterpriseKey = signOfflineLicenseToken({
      schema_version: 1,
      license_id: 'LIC-ENT-2026',
      edition: 'enterprise',
      customer_name: 'Enterprise Corp',
      organization_name: 'Default Organization',
      issued_at: new Date(Date.now() - 86400000).toISOString(),
      expires_at: new Date(Date.now() + 365 * 86400000).toISOString()
    }, TEST_LICENSE_SIGNING_KEY);
    const entAct = await apiJson('/api/v1/system/license/activate', adminToken, {
      method: 'POST',
      body: JSON.stringify({ license_key: enterpriseKey })
    });
    assert.equal(entAct.status, 200);
    assert.equal(entAct.json.edition, 'enterprise');
    assert.equal(entAct.json.limits.max_assets, null);

    const slaJson = await apiJson('/api/v1/enterprise/sla-report', adminToken);
    assert.equal(slaJson.status, 200);
    assert.equal(slaJson.json.license_id, 'LIC-ENT-2026');
    assert.equal(typeof slaJson.json.availability_and_assets.operational_availability_pct, 'number');
    assert.equal(slaJson.json.resilience_and_dr.dr_compliance_pct, 100);

    const slaCsvRes = await fetch(`${BASE_URL}/api/v1/enterprise/sla-report?format=csv`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(slaCsvRes.status, 200);
    const slaCsvBuf = Buffer.from(await slaCsvRes.arrayBuffer());
    assert.equal(slaCsvBuf[0], 0xef);
    assert.ok(slaCsvBuf.subarray(3).toString('utf-8').startsWith('metric,value'));

    const bundleRes = await apiJson('/api/v1/enterprise/support-bundle', adminToken);
    assert.equal(bundleRes.status, 200);
    assert.equal(bundleRes.json.bundle_type, 'ecc_sanitized_support_bundle');
    assert.equal(bundleRes.json.subscription.license_id, 'LIC-ENT-2026');
    const bundleRaw = JSON.stringify(bundleRes.json);
    assert.equal(bundleRaw.includes('scrypt:'), false, 'Support bundle must not contain password hashes');
    assert.equal(bundleRaw.includes(TEST_LICENSE_SIGNING_KEY), false, 'Support bundle must not leak signing keys');
    assert.equal(bundleRaw.includes(adminToken), false, 'Support bundle must not leak bearer tokens');

    // Non-admin blocked from Enterprise endpoints
    assert.equal((await apiJson('/api/v1/enterprise/sla-report', editorToken)).status, 403);
    assert.equal((await apiJson('/api/v1/enterprise/support-bundle', viewerToken)).status, 403);

    // Deactivate license -> cleanly reverts to Community without losing data
    const deact = await apiJson('/api/v1/system/license/deactivate', adminToken, { method: 'POST' });
    assert.equal(deact.status, 200);
    assert.equal(deact.json.edition, 'community');
    assert.equal((await apiJson('/api/v1/enterprise/sla-report', adminToken)).status, 403);
    console.log('✓ 14. Commercial edition boundaries, offline ECC1 activation, quotas, SLA report & sanitized support bundle');

    // Strict DELETE route IDs reject parseInt prefixes, fractions, zero and unsafe integers.
    const deleteCases = [
      '/api/v1/departments',
      '/api/v1/employees',
      '/api/v1/assets',
      '/api/v1/software-licenses',
      '/api/v1/maintenance-requests'
    ];
    for (const route of deleteCases) {
      for (const invalidId of ['123abc', '1.5', '0', '9007199254740992']) {
        const rejected = await apiJson(`${route}/${invalidId}`, adminToken, { method: 'DELETE' });
        assert.equal(rejected.status, 422, `DELETE ${route} must reject invalid ID ${invalidId}`);
      }
    }

    const deleteDepartment = await apiJson('/api/v1/departments', adminToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Atomic Delete Department', code: 'DEL-ATOMIC-01' })
    });
    assert.equal(deleteDepartment.status, 201);
    const deleteEmployee = await apiJson('/api/v1/employees', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        employee_number: 'DEL-ATOMIC-001',
        full_name: 'Atomic Delete Employee',
        department_id: deleteDepartment.json.id
      })
    });
    assert.equal(deleteEmployee.status, 201);
    const deleteMaintenance = await apiJson('/api/v1/maintenance-requests', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        asset_id: withinQuotaAsset.json.id,
        title: 'Atomic Delete Maintenance',
        description: 'Verify delete and audit are committed together'
      })
    });
    assert.equal(deleteMaintenance.status, 201);
    const deleteLicense = await apiJson('/api/v1/software-licenses', editorToken, {
      method: 'POST',
      body: JSON.stringify({ name: 'Atomic Delete License', license_type: 'subscription', seats_total: 10 })
    });
    assert.equal(deleteLicense.status, 201);

    const dbFile = path.join(tmpDataDir, 'ecc_store.json');
    const renameFailureMarker = path.join(tmpDataDir, 'fail-next-db-rename');
    async function verifyAtomicDelete(config: {
      route: string;
      listRoute: string;
      collection: string;
      id: number;
      entityType: string;
      action: string;
    }) {
      fs.writeFileSync(renameFailureMarker, 'inject one persistence failure');
      const failed = await apiJson(config.route, adminToken, { method: 'DELETE' });
      assert.equal(failed.status, 500, `${config.action} must report persistence failure`);

      const persistedAfterFailure = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
      assert.ok(persistedAfterFailure[config.collection].some((item: any) => item.id === config.id),
        `${config.action}: entity must remain persisted after failed commit`);
      assert.equal(persistedAfterFailure.auditEvents.some((event: any) =>
        event.action === config.action && event.entity_type === config.entityType && event.entity_id === String(config.id)
      ), false, `${config.action}: failed delete must not persist an audit event`);

      const liveList = await apiJson(config.listRoute, adminToken);
      assert.ok(liveList.json.some((item: any) => item.id === config.id),
        `${config.action}: in-memory state must roll back after failed commit`);

      const committed = await apiJson(config.route, adminToken, { method: 'DELETE' });
      assert.equal(committed.status, 204, `${config.action} should succeed after storage recovers`);
      const persistedAfterSuccess = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
      assert.equal(persistedAfterSuccess[config.collection].some((item: any) => item.id === config.id), false,
        `${config.action}: successful delete must remove the entity`);
      assert.equal(persistedAfterSuccess.auditEvents.some((event: any) =>
        event.action === config.action && event.entity_type === config.entityType && event.entity_id === String(config.id)
      ), true, `${config.action}: successful delete must persist its audit event`);
    }

    await verifyAtomicDelete({
      route: `/api/v1/maintenance-requests/${deleteMaintenance.json.id}`,
      listRoute: '/api/v1/maintenance-requests',
      collection: 'maintenanceRequests',
      id: deleteMaintenance.json.id,
      entityType: 'maintenance_request',
      action: 'maintenance.deleted'
    });
    await verifyAtomicDelete({
      route: `/api/v1/assets/${withinQuotaAsset.json.id}`,
      listRoute: '/api/v1/assets',
      collection: 'assets',
      id: withinQuotaAsset.json.id,
      entityType: 'asset',
      action: 'asset.deleted'
    });
    await verifyAtomicDelete({
      route: `/api/v1/employees/${deleteEmployee.json.id}`,
      listRoute: '/api/v1/employees',
      collection: 'employees',
      id: deleteEmployee.json.id,
      entityType: 'employee',
      action: 'employee.delete'
    });
    await verifyAtomicDelete({
      route: `/api/v1/departments/${deleteDepartment.json.id}`,
      listRoute: '/api/v1/departments',
      collection: 'departments',
      id: deleteDepartment.json.id,
      entityType: 'department',
      action: 'department.delete'
    });
    await verifyAtomicDelete({
      route: `/api/v1/software-licenses/${deleteLicense.json.id}`,
      listRoute: '/api/v1/software-licenses',
      collection: 'softwareLicenses',
      id: deleteLicense.json.id,
      entityType: 'software_license',
      action: 'software.deleted'
    });
    console.log('✓ 15. Strict DELETE IDs and atomic delete/audit rollback across all five resource types');

    console.log('\nALL ECC INTEGRATION & SECURITY PARITY TESTS PASSED (15/15 SUITES)!');
  } catch (err) {
    console.error('TEST FAILURE:', err);
    if (stderrBuf) {
      console.error('SERVER STDERR:\n', stderrBuf);
    }
    process.exitCode = 1;
  } finally {
    if (serverProc.pid) {
      try {
        process.kill(-serverProc.pid, 'SIGTERM');
      } catch { /* already exited */ }
      await sleep(250);
      try {
        process.kill(-serverProc.pid, 'SIGKILL');
      } catch { /* already exited */ }
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

runTests();
