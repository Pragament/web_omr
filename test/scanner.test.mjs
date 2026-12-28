import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteScan, ScannerError } from '../src/scanner.ts';

const failing = error => async () => { throw error; };

test('deleting a scan asks the scanner to delete that job', async () => {
  const calls = [];
  await deleteScan(async (path, init) => { calls.push([path, init.method]); }, 'job1');
  assert.deepEqual(calls, [['/jobs/job1', 'DELETE']]);
});

test('a job lost in a scanner restart counts as deleted', async () => {
  await deleteScan(failing(new ScannerError(404)), 'job1');
});

test('other scanner problems are still reported', async () => {
  await assert.rejects(deleteScan(failing(new ScannerError(409)), 'job1'), /HTTP 409/);
  await assert.rejects(deleteScan(failing(new Error('Could not reach the local scanner')), 'job1'), /Could not reach/);
});
