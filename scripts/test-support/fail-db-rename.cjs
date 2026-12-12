'use strict';

const fs = require('node:fs');

const markerPath = process.env.ECC_TEST_RENAME_FAILURE_MARKER;
if (markerPath) {
  const originalRenameSync = fs.renameSync;
  fs.renameSync = function (source, destination) {
    if (destination === process.env.ECC_DATA_DIR + '/ecc_store.json' && fs.existsSync(markerPath)) {
      fs.unlinkSync(markerPath);
      const error = new Error('Injected database rename failure for restore atomicity test');
      error.code = 'EIO';
      throw error;
    }
    return originalRenameSync.apply(this, arguments);
  };
}
