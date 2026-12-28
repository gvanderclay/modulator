import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { computePackDigest } from '../src/contracts/index.mjs';
import {
  canonicalizeRepoPath,
  createTrustStore,
  loadRepoModulatorDir,
  resolvePacks,
} from '../src/packs/index.mjs';
import { resolveMainWorktreeCheckout } from '../src/packs/trust-store.mjs';
import { createDefaultRegistry } from '../src/detectors/index.mjs';
import { buildPiAdapterCapabilities } from '../src/adapters/pi/index.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'modulator-worktree-trust-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTeamPack(id = 'wt-team', tell = 'Run checks before finishing.') {
  const pack = {
    schema_version: 'pathguided-modulator-rule-pack/v2',
    pack_id: id,
    layer: 'team',
    version: '1.0.0',
    owner: 'test',
    description: 'Worktree trust test pack.',
    rules: [
      {
        id: 'team-check-reminder',
        pack: 'team',
        when: { event: 'tool_result', role: 'build', detector: 'files_edited', params: { globs: ['src/**'] } },
        do: { tell },
        limit: { per_session: 1 },
      },
    ],
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initRepoWithWorktree(root, pack) {
  const mainRepo = join(root, 'main-repo');
  const worktree = join(root, 'wt-feature');
  mkdirSync(join(mainRepo, '.modulator'), { recursive: true });
  writeFileSync(join(mainRepo, '.modulator', 'pack.json'), `${JSON.stringify(pack, null, 2)}\n`);
  git(mainRepo, 'init', '-q', '-b', 'main');
  git(mainRepo, 'add', '.modulator/pack.json');
  git(mainRepo, 'commit', '-q', '-m', 'init');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  return { mainRepo, worktree };
}

describe('Linked Git worktree trust fallback', () => {
  it('inherits exact-digest approval from the verified main checkout', (t) => {
    const root = makeTempDir(t);
    const pack = makeTeamPack();
    const { mainRepo, worktree } = initRepoWithWorktree(root, pack);
    const trustStore = createTrustStore({ stateDir: join(root, 'state') });

    assert.equal(resolveMainWorktreeCheckout(canonicalizeRepoPath(mainRepo)), null);
    assert.equal(
      resolveMainWorktreeCheckout(canonicalizeRepoPath(worktree)),
      canonicalizeRepoPath(mainRepo),
    );

    // Unapproved in both -> fails closed
    assert.equal(trustStore.check({ repoPath: worktree, pack }).approved, false);

    // Approve only main checkout -> linked worktree inherits approval
    trustStore.approve({ repoPath: mainRepo, pack });
    const res = trustStore.check({ repoPath: worktree, pack });
    assert.equal(res.approved, true);
    assert.equal(res.status, 'approved');
    assert.equal(res.inherited_from, canonicalizeRepoPath(mainRepo));

    // Also resolves end-to-end through resolvePacks
    const registry = createDefaultRegistry();
    const loaded = loadRepoModulatorDir(worktree, { registry, includeFailedTeamPacks: true });
    assert.equal(loaded.ok, true, JSON.stringify(loaded.issues));
    const resolved = resolvePacks(loaded.packs, {
      registry,
      capabilities: buildPiAdapterCapabilities(),
      trustStore,
      repoPath: worktree,
    });
    assert.equal(resolved.activeRules.some((r) => r.rule.id === 'team-check-reminder'), true);
  });

  it('fails closed when the worktree modifies the pack digest', (t) => {
    const root = makeTempDir(t);
    const packV1 = makeTeamPack('wt-team', 'Version 1');
    const packV2 = makeTeamPack('wt-team', 'Version 2');
    const { mainRepo, worktree } = initRepoWithWorktree(root, packV1);
    const trustStore = createTrustStore({ stateDir: join(root, 'state') });

    trustStore.approve({ repoPath: mainRepo, pack: packV1 });
    writeFileSync(join(worktree, '.modulator', 'pack.json'), `${JSON.stringify(packV2, null, 2)}\n`);

    const res = trustStore.check({ repoPath: worktree, pack: packV2 });
    assert.equal(res.approved, false);
    assert.equal(res.status, 'digest_changed');
    assert.equal(res.previous_digest, packV1.digest);
  });

  it('revokes inherited trust when the main checkout or the worktree itself is revoked', (t) => {
    const root = makeTempDir(t);
    const pack = makeTeamPack();
    const { mainRepo, worktree } = initRepoWithWorktree(root, pack);
    const trustStore = createTrustStore({ stateDir: join(root, 'state') });

    trustStore.approve({ repoPath: mainRepo, pack });
    assert.equal(trustStore.check({ repoPath: worktree, pack }).approved, true);

    // Revoking main revokes inherited worktrees immediately
    trustStore.revoke({ repoPath: mainRepo, packId: pack.pack_id });
    const afterMainRevoke = trustStore.check({ repoPath: worktree, pack });
    assert.equal(afterMainRevoke.approved, false);
    assert.equal(afterMainRevoke.status, 'revoked');

    // Re-approving main restores inheritance, unless worktree itself is revoked locally
    trustStore.approve({ repoPath: mainRepo, pack });
    trustStore.approve({ repoPath: worktree, pack });
    trustStore.revoke({ repoPath: worktree, packId: pack.pack_id });
    const afterLocalRevoke = trustStore.check({ repoPath: worktree, pack });
    assert.equal(afterLocalRevoke.approved, false);
    assert.equal(afterLocalRevoke.status, 'revoked');
  });

  it('refuses a spoofed .git file pointing at an approved repository worktree metadata', (t) => {
    const root = makeTempDir(t);
    const pack = makeTeamPack();
    const { mainRepo, worktree } = initRepoWithWorktree(root, pack);
    const trustStore = createTrustStore({ stateDir: join(root, 'state') });
    trustStore.approve({ repoPath: mainRepo, pack });

    // Create an unrelated repo copying the worktree's .git pointer verbatim
    const spoofed = join(root, 'spoofed-repo');
    mkdirSync(join(spoofed, '.modulator'), { recursive: true });
    writeFileSync(join(spoofed, '.modulator', 'pack.json'), `${JSON.stringify(pack, null, 2)}\n`);
    writeFileSync(join(spoofed, '.git'), readFileSync(join(worktree, '.git'), 'utf8'));

    assert.equal(resolveMainWorktreeCheckout(canonicalizeRepoPath(spoofed)), null);
    const res = trustStore.check({ repoPath: spoofed, pack });
    assert.equal(res.approved, false);
    assert.equal(res.status, 'unapproved');
  });
});
