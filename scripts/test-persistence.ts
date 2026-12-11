import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeDatabaseAtomically } from '../server/persistence';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-persistence-test-'));

try {
  const databasePath = path.join(tempDir, 'ecc_store.json');

  // A successful write creates the complete snapshot with restrictive permissions.
  writeDatabaseAtomically(databasePath, '{"revision":1}');
  assert.equal(fs.readFileSync(databasePath, 'utf-8'), '{"revision":1}');
  assert.equal(fs.statSync(databasePath).mode & 0o777, 0o600);

  // A failed final rename must preserve the previous committed file and clean up
  // the temporary snapshot instead of leaving a partial or misleading database.
  const originalRenameSync = fs.renameSync;
  let rollbackCalled = false;
  (fs as any).renameSync = () => {
    const error = new Error('simulated rename failure') as NodeJS.ErrnoException;
    error.code = 'EIO';
    throw error;
  };

  try {
    assert.throws(
      () => writeDatabaseAtomically(databasePath, '{"revision":2}', () => { rollbackCalled = true; }),
      /simulated rename failure/
    );
  } finally {
    (fs as any).renameSync = originalRenameSync;
  }

  assert.equal(rollbackCalled, true, 'failure callback must run');
  assert.equal(fs.readFileSync(databasePath, 'utf-8'), '{"revision":1}', 'previous committed snapshot must survive');
  assert.deepEqual(fs.readdirSync(tempDir), ['ecc_store.json'], 'temporary file must be removed after failure');

  // A later successful write must still work after the simulated storage error.
  writeDatabaseAtomically(databasePath, '{"revision":3}');
  assert.equal(fs.readFileSync(databasePath, 'utf-8'), '{"revision":3}');

  console.log('PERSISTENCE FAILURE REGRESSION TESTS PASSED');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
