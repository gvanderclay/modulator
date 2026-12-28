import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSafetyApprovalCheck, createPiAdapter } from '../src/adapters/pi/adapter.mjs';
import { resolveSessionConfig } from '../src/config/resolve-config.mjs';

test('defaultSafetyApprovalCheck enforces checkout_boundary modes accurately', () => {
  const root = mkdtempSync(join(tmpdir(), 'modulator-boundary-'));
  const checkout = join(root, 'repo');
  const sibling = join(root, 'sibling');
  mkdirSync(checkout, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const insideFile = join(checkout, 'inside.txt');
  const outsideFile = join(sibling, 'outside.txt');
  writeFileSync(insideFile, 'in\n');
  writeFileSync(outsideFile, 'out\n');

  // strict (default): blocks both read and edit outside checkout
  assert.equal(defaultSafetyApprovalCheck({ tool: 'read', input: { path: outsideFile }, cwd: checkout }).approved, false);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'edit', input: { path: outsideFile }, cwd: checkout }).approved, false);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'read', input: { path: insideFile }, cwd: checkout }).approved, true);

  // writes-only: allows read/grep outside checkout, still blocks edit/write outside checkout
  assert.equal(defaultSafetyApprovalCheck({ tool: 'read', input: { path: outsideFile }, cwd: checkout, checkoutBoundary: 'writes-only' }).approved, true);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'grep', input: { path: sibling }, cwd: checkout, checkoutBoundary: 'writes-only' }).approved, true);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'edit', input: { path: outsideFile }, cwd: checkout, checkoutBoundary: 'writes-only' }).approved, false);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'write', input: { path: outsideFile }, cwd: checkout, checkoutBoundary: 'writes-only' }).approved, false);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'edit', input: { path: insideFile }, cwd: checkout, checkoutBoundary: 'writes-only' }).approved, true);

  // off: allows read and edit outside checkout
  assert.equal(defaultSafetyApprovalCheck({ tool: 'read', input: { path: outsideFile }, cwd: checkout, checkoutBoundary: 'off' }).approved, true);
  assert.equal(defaultSafetyApprovalCheck({ tool: 'edit', input: { path: outsideFile }, cwd: checkout, checkoutBoundary: 'off' }).approved, true);

  // legacy enforceCheckoutBoundary: false behaves like off
  assert.equal(defaultSafetyApprovalCheck({ tool: 'edit', input: { path: outsideFile }, cwd: checkout, enforceCheckoutBoundary: false }).approved, true);
});

test('createPiAdapter respects checkoutBoundary option', async () => {
  const root = mkdtempSync(join(tmpdir(), 'modulator-adapter-boundary-'));
  const checkout = join(root, 'repo');
  const sibling = join(root, 'sibling');
  mkdirSync(checkout, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const outsideFile = join(sibling, 'donor.rs');
  writeFileSync(outsideFile, 'fn main() {}\n');

  const writesOnly = createPiAdapter({ cwd: checkout, scratchDir: join(root, 'scratch1'), checkoutBoundary: 'writes-only' });
  const readRes = await writesOnly.runApprovalCheck({ tool: 'read', input: { path: outsideFile }, event: { session_id: 's1' } });
  const editRes = await writesOnly.runApprovalCheck({ tool: 'edit', input: { path: outsideFile }, event: { session_id: 's1' } });
  assert.equal(readRes.approved, true);
  assert.equal(editRes.approved, false);

  const off = createPiAdapter({ cwd: checkout, scratchDir: join(root, 'scratch2'), checkoutBoundary: 'off' });
  const offEditRes = await off.runApprovalCheck({ tool: 'edit', input: { path: outsideFile }, event: { session_id: 's2' } });
  assert.equal(offEditRes.approved, true);
});

test('resolveSessionConfig resolves checkout_boundary from user config and env override', () => {
  const root = mkdtempSync(join(tmpdir(), 'modulator-resolve-boundary-'));
  const checkout = join(root, 'repo');
  const cfgPath = join(root, 'user-config.json');
  mkdirSync(checkout, { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ checkout_boundary: 'writes-only' }));

  const fromUser = resolveSessionConfig({ adapterId: 'pi', cwd: checkout, env: { MODULATOR_USER_CONFIG: cfgPath } });
  assert.equal(fromUser.checkoutBoundary, 'writes-only');
  assert.equal(fromUser.sources.checkoutBoundary, cfgPath);

  const fromEnv = resolveSessionConfig({
    adapterId: 'pi', cwd: checkout,
    env: { MODULATOR_USER_CONFIG: cfgPath, MODULATOR_CHECKOUT_BOUNDARY: 'off' },
  });
  assert.equal(fromEnv.checkoutBoundary, 'off');
  assert.equal(fromEnv.sources.checkoutBoundary, 'MODULATOR_CHECKOUT_BOUNDARY');

  assert.throws(
    () => resolveSessionConfig({ adapterId: 'pi', cwd: checkout, env: { MODULATOR_USER_CONFIG: '', MODULATOR_CHECKOUT_BOUNDARY: 'invalid' } }),
    /Invalid checkout_boundary/,
  );
});
