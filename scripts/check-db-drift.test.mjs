import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  applyProductionMigrationAliases,
  buildLocalMigrationInventory,
  checkDuplicateMigrationCoverage,
  classifyPsqlFailure,
  compareMigrationVersions,
  getDriftCheckConfig,
  loadProductionMigrationAliasRegistry,
  parsePsqlMigrationVersions,
  parsePsqlRemoteMigrations,
  remoteMigrationHistory,
  shouldAllowPendingDrift,
  validateProductionMigrationAliasRegistry,
} from './check-db-drift.mjs';

function migration(filename, version, name) {
  return { filename, version, name };
}

function inventory(...migrations) {
  return buildLocalMigrationInventory(migrations);
}

function remote(version, name = '') {
  return { version, name };
}

function aliasRegistry(aliases) {
  return { schema_version: 2, environment: 'production', aliases };
}

function verifiedAlias(remoteId, repositoryFile) {
  return {
    remote_id: remoteId,
    repository_file: repositoryFile,
    evidence: 'docs/PRODUCTION_MIGRATION_ALIAS_EVIDENCE.md#verified-aliases',
  };
}

const SINGLE_FILE_INVENTORY = inventory(migration('085_opera_pilot_flag.sql', '085', 'opera_pilot_flag'));

test('numeric history still compares by canonical numeric identifier', () => {
  assert.deepEqual(compareMigrationVersions(['001', '002', '130'], ['1', '2']), {
    missingOnRemote: ['130'], unknownOnRemote: [],
  });
});

test('reports database-only migrations instead of relying on counts', () => {
  assert.deepEqual(compareMigrationVersions(['001', '003'], ['1', '2']), {
    missingOnRemote: ['3'], unknownOnRemote: ['2'],
  });
});

test('parses structured psql migration rows without normalizing identifiers', () => {
  assert.deepEqual(parsePsqlRemoteMigrations('{"version":"001","name":"first"}\n{"version":20260728090702,"name":"opera_pilot_flag"}\n'), [
    remote('001', 'first'), remote('20260728090702', 'opera_pilot_flag'),
  ]);
  assert.deepEqual(parsePsqlMigrationVersions('  001\n039\n'), ['001', '039']);
});

test('rejects malformed structured psql migration rows', () => {
  assert.throws(() => parsePsqlRemoteMigrations('{"version":"001"}\n'), /name/);
});

test('exact production timestamp and stored migration name reconcile to one local file', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  const resolved = applyProductionMigrationAliases(
    [remote('20260728090702', 'opera_pilot_flag')], registry, SINGLE_FILE_INVENTORY,
  );
  assert.deepEqual(resolved.effectiveRemoteVersions, ['085']);
  assert.deepEqual(resolved.verifiedAliases, [{
    remoteId: '20260728090702', repositoryFile: '085_opera_pilot_flag.sql', repositoryId: '085', source: 'remote-name',
  }]);

  const filenameResolved = applyProductionMigrationAliases(
    [remote('20260728090703', '085_opera_pilot_flag.sql')], registry, SINGLE_FILE_INVENTORY,
  );
  assert.deepEqual(filenameResolved.effectiveRemoteVersions, ['085']);
});

test('exact repository filename stems are production migration evidence', () => {
  const local = inventory(
    migration('053_fix_jwt_role_claim.sql', '053', 'fix_jwt_role_claim'),
    migration('085_opera_pilot_flag.sql', '085', 'opera_pilot_flag'),
  );
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), local);

  const jwt = applyProductionMigrationAliases(
    [remote('20260604064032', '053_fix_jwt_role_claim')], registry, local,
  );
  assert.deepEqual(jwt.verifiedAliases, [{
    remoteId: '20260604064032', repositoryFile: '053_fix_jwt_role_claim.sql', repositoryId: '053', source: 'remote-name',
  }]);

  const opera = applyProductionMigrationAliases(
    [remote('20260728090702', '085_opera_pilot_flag')], registry, local,
  );
  assert.deepEqual(opera.verifiedAliases, [{
    remoteId: '20260728090702', repositoryFile: '085_opera_pilot_flag.sql', repositoryId: '085', source: 'remote-name',
  }]);
});

test('similar-but-not-exact repository filename stems remain unresolved', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  for (const name of [
    '85_opera_pilot_flag', '085-opera-pilot-flag', 'prefix_085_opera_pilot_flag', '085_opera_pilot',
  ]) {
    const row = remote('20260728090702', name);
    const resolved = applyProductionMigrationAliases([row], registry, SINGLE_FILE_INVENTORY);
    assert.deepEqual(resolved.unresolvedRemoteRows, [row]);
  }
});

test('a repository filename stem remains unresolved when another migration has the same parsed name', () => {
  const local = inventory(
    migration('085_opera_pilot_flag.sql', '085', 'opera_pilot_flag'),
    migration('090_other.sql', '090', '085_opera_pilot_flag'),
  );
  const row = remote('20260728090702', '085_opera_pilot_flag');
  const resolved = applyProductionMigrationAliases(
    [row], validateProductionMigrationAliasRegistry(aliasRegistry([]), local), local,
  );

  assert.deepEqual(resolved.unresolvedRemoteRows, [row]);
});

test('incorrect, missing, and ambiguous remote names remain unresolved', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  for (const row of [remote('20260728090702', 'not_opera'), remote('20260728090702')]) {
    const resolved = applyProductionMigrationAliases([row], registry, SINGLE_FILE_INVENTORY);
    assert.deepEqual(resolved.effectiveRemoteVersions, ['20260728090702']);
    assert.deepEqual(resolved.unresolvedRemoteRows, [row]);
  }

  const ambiguousInventory = inventory(
    migration('039_one.sql', '039', 'shared_name'), migration('042_two.sql', '042', 'shared_name'),
  );
  const resolved = applyProductionMigrationAliases(
    [remote('20260728090702', 'shared_name')],
    validateProductionMigrationAliasRegistry(aliasRegistry([]), ambiguousInventory),
    ambiguousInventory,
  );
  assert.deepEqual(resolved.unresolvedRemoteRows, [remote('20260728090702', 'shared_name')]);
});

test('production reconciliation never applies to staging', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  const staging = applyProductionMigrationAliases(
    [remote('20260728090702', 'opera_pilot_flag')], registry, SINGLE_FILE_INVENTORY, 'staging',
  );
  assert.deepEqual(staging.effectiveRemoteVersions, ['20260728090702']);
  assert.deepEqual(staging.verifiedAliases, []);
});

const DUPLICATE_MIGRATION_GROUPS = [
  ['039', ['039_drop_room_status_history_trigger.sql', '039_drop_unused_indexes.sql']],
  ['042', ['042_guest_requests_priority.sql', '042_lost_found_photos_bucket.sql', '042_room_assignment_clean_type.sql']],
  ['110', ['110_room_unavailability_type.sql', '110_work_order_console_features.sql']],
];

function duplicateInventory(version, files) {
  return inventory(...files.map((filename) => migration(
    filename, version, filename.replace(/^\d+_/, '').replace(/\.sql$/, ''),
  )));
}

function reconcileDuplicateFiles(local, files) {
  const rows = files.map((filename, index) => remote(
    `202607280907${String(index + 1).padStart(2, '0')}`,
    filename.replace(/^\d+_/, '').replace(/\.sql$/, ''),
  ));
  return applyProductionMigrationAliases(
    rows, validateProductionMigrationAliasRegistry(aliasRegistry([]), local), local,
  );
}

for (const [version, files] of DUPLICATE_MIGRATION_GROUPS) {
  test(`independently reconciles all grandfathered duplicate ${version} files`, () => {
    const local = duplicateInventory(version, files);
    const resolved = reconcileDuplicateFiles(local, files);
    assert.deepEqual(resolved.effectiveRemoteVersions, files.map(() => version));
    assert.equal(new Set(resolved.verifiedAliases.map((item) => item.repositoryFile)).size, files.length);
    assert.deepEqual(compareMigrationVersions(files.map(() => version), resolved.effectiveRemoteVersions), {
      missingOnRemote: [], unknownOnRemote: [],
    });
  });
}

test('production duplicate 039 coverage fails with one file unverified and passes only when both exact files reconcile', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[0];
  const local = duplicateInventory(version, files);
  const partial = reconcileDuplicateFiles(local, files.slice(0, 1));
  assert.deepEqual(checkDuplicateMigrationCoverage(local, partial.verifiedAliases), {
    groups: [{ version, verifiedFiles: [files[0]], unverifiedFiles: [files[1]] }],
    incompleteGroups: [{ version, verifiedFiles: [files[0]], unverifiedFiles: [files[1]] }],
  });

  const complete = reconcileDuplicateFiles(local, files);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, complete.verifiedAliases).incompleteGroups, []);
});

test('production duplicate 042 coverage fails at one or two reconciled files and passes only at three', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[1];
  const local = duplicateInventory(version, files);
  for (const provenCount of [1, 2]) {
    const partial = reconcileDuplicateFiles(local, files.slice(0, provenCount));
    assert.deepEqual(checkDuplicateMigrationCoverage(local, partial.verifiedAliases).incompleteGroups, [{
      version,
      verifiedFiles: files.slice(0, provenCount),
      unverifiedFiles: files.slice(provenCount),
    }]);
  }

  const complete = reconcileDuplicateFiles(local, files);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, complete.verifiedAliases).incompleteGroups, []);
});

test('duplicate 042 filename stems independently prove only their exact files', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[1];
  const local = duplicateInventory(version, files);
  const rows = files.map((filename, index) => remote(
    `202607280909${String(index + 1).padStart(2, '0')}`,
    filename.replace(/\.sql$/, ''),
  ));
  const resolved = applyProductionMigrationAliases(
    rows, validateProductionMigrationAliasRegistry(aliasRegistry([]), local), local,
  );

  assert.deepEqual(resolved.verifiedAliases.map((alias) => alias.repositoryFile), files);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, resolved.verifiedAliases).incompleteGroups, []);
});

test('production duplicate 110 coverage fails with one reconciled file and passes with both', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[2];
  const local = duplicateInventory(version, files);
  const partial = reconcileDuplicateFiles(local, files.slice(0, 1));
  assert.deepEqual(checkDuplicateMigrationCoverage(local, partial.verifiedAliases).incompleteGroups, [{
    version,
    verifiedFiles: [files[0]],
    unverifiedFiles: [files[1]],
  }]);

  const complete = reconcileDuplicateFiles(local, files);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, complete.verifiedAliases).incompleteGroups, []);
});

test('a checked-in manual alias is file-level proof for its duplicate migration target', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[0];
  const local = duplicateInventory(version, files);
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([
    verifiedAlias('20260728090702', files[1]),
  ]), local);
  const resolved = applyProductionMigrationAliases([
    remote('20260728090701', files[0].replace(/^\d+_/, '').replace(/\.sql$/, '')),
    remote('20260728090702'),
  ], registry, local);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, resolved.verifiedAliases).incompleteGroups, []);
});

test('a numeric production row cannot prove a duplicate file group, while unique and staging histories retain their normal behavior', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[0];
  const local = duplicateInventory(version, files);
  const numericOnly = applyProductionMigrationAliases(
    [remote(version)], validateProductionMigrationAliasRegistry(aliasRegistry([]), local), local,
  );
  assert.deepEqual(compareMigrationVersions(local.map((item) => item.version), numericOnly.effectiveRemoteVersions), {
    missingOnRemote: [], unknownOnRemote: [],
  });
  assert.deepEqual(checkDuplicateMigrationCoverage(local, numericOnly.verifiedAliases).incompleteGroups, [{
    version, verifiedFiles: [], unverifiedFiles: files,
  }]);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, [], 'staging'), {
    groups: [], incompleteGroups: [],
  });

  assert.deepEqual(checkDuplicateMigrationCoverage(SINGLE_FILE_INVENTORY, [], 'production'), {
    groups: [], incompleteGroups: [],
  });
  assert.deepEqual(compareMigrationVersions(['085'], ['085']), {
    missingOnRemote: [], unknownOnRemote: [],
  });
});

test('a numeric production row rejects a timestamp alias for a unique local migration version', () => {
  const local = inventory(migration('050_example.sql', '050', 'example'));
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), local);

  assert.throws(() => applyProductionMigrationAliases([
    remote('50'), remote('20260728090702', 'example'),
  ], registry, local), /would hide a second remote identifier for canonical migration 50/);
});

test('numeric production history permits only distinct exact-file proofs for duplicate 042 migrations', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[1];
  const local = duplicateInventory(version, files);
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), local);
  const rowsFor = (count) => [
    remote('42'),
    ...files.slice(0, count).map((filename, index) => remote(
      `202607280908${String(index + 1).padStart(2, '0')}`,
      filename.replace(/^\d+_/, '').replace(/\.sql$/, ''),
    )),
  ];

  const one = applyProductionMigrationAliases(rowsFor(1), registry, local);
  assert.deepEqual(one.verifiedAliases.map((alias) => alias.repositoryFile), files.slice(0, 1));
  assert.deepEqual(checkDuplicateMigrationCoverage(local, one.verifiedAliases).incompleteGroups, [{
    version, verifiedFiles: files.slice(0, 1), unverifiedFiles: files.slice(1),
  }]);

  const two = applyProductionMigrationAliases(rowsFor(2), registry, local);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, two.verifiedAliases).incompleteGroups, [{
    version, verifiedFiles: files.slice(0, 2), unverifiedFiles: files.slice(2),
  }]);

  const complete = applyProductionMigrationAliases(rowsFor(3), registry, local);
  assert.deepEqual(complete.verifiedAliases.map((alias) => alias.repositoryFile), files);
  assert.deepEqual(checkDuplicateMigrationCoverage(local, complete.verifiedAliases).incompleteGroups, []);
});

test('--allow-pending cannot override incomplete production duplicate coverage', () => {
  const [version, files] = DUPLICATE_MIGRATION_GROUPS[0];
  const local = duplicateInventory(version, files);
  const partial = reconcileDuplicateFiles(local, files.slice(0, 1));
  const coverage = checkDuplicateMigrationCoverage(local, partial.verifiedAliases);
  assert.equal(shouldAllowPendingDrift({ missingOnRemote: ['085'], unknownOnRemote: [] }, true, coverage), false);
});

test('one timestamp cannot claim multiple repository files', () => {
  const local = inventory(
    migration('039_first.sql', '039', 'first'), migration('039_second.sql', '039', 'second'),
  );
  assert.throws(() => validateProductionMigrationAliasRegistry(aliasRegistry([
    verifiedAlias('20260728090702', '039_first.sql'), verifiedAlias('20260728090702', '039_second.sql'),
  ]), local), /Duplicate remote production migration alias/);
  assert.throws(() => applyProductionMigrationAliases([
    remote('20260728090702', 'first'), remote('20260728090702', 'second'),
  ], validateProductionMigrationAliasRegistry(aliasRegistry([]), local), local), /appears in multiple production migration rows/);
});

test('one exact repository file cannot be claimed by multiple remote rows', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  assert.throws(() => applyProductionMigrationAliases([
    remote('20260728090702', 'opera_pilot_flag'), remote('20260728090703', 'opera_pilot_flag'),
  ], registry, SINGLE_FILE_INVENTORY), /claimed by multiple production migration rows/);
});

test('two timestamp rows cannot claim the same repository filename stem', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  assert.throws(() => applyProductionMigrationAliases([
    remote('20260728090702', '085_opera_pilot_flag'),
    remote('20260728090703', '085_opera_pilot_flag'),
  ], registry, SINGLE_FILE_INVENTORY), /claimed by multiple production migration rows/);
});

test('manual aliases target exact files and fail when they contradict a stored remote name', () => {
  const local = inventory(
    migration('085_opera_pilot_flag.sql', '085', 'opera_pilot_flag'),
    migration('090_stripe_webhook_events.sql', '090', 'stripe_webhook_events'),
  );
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([
    verifiedAlias('20260728090702', '090_stripe_webhook_events.sql'),
  ]), local);
  assert.throws(() => applyProductionMigrationAliases(
    [remote('20260728090702', 'opera_pilot_flag')], registry, local,
  ), /contradicts exact remote migration-name match/);
});

test('manual aliases may share a numeric version only when they target different files', () => {
  const local = inventory(
    migration('039_first.sql', '039', 'first'), migration('039_second.sql', '039', 'second'),
  );
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([
    verifiedAlias('20260728090702', '039_first.sql'), verifiedAlias('20260728090703', '039_second.sql'),
  ]), local);
  const resolved = applyProductionMigrationAliases([
    remote('20260728090702'), remote('20260728090703'),
  ], registry, local);
  assert.deepEqual(resolved.effectiveRemoteVersions, ['039', '039']);
});

test('unknown remote rows fail closed and pending migrations require no unresolved rows', () => {
  const registry = validateProductionMigrationAliasRegistry(aliasRegistry([]), SINGLE_FILE_INVENTORY);
  const resolved = applyProductionMigrationAliases([remote('20269999121212', 'unknown')], registry, SINGLE_FILE_INVENTORY);
  const unresolved = compareMigrationVersions(['085', '086'], resolved.effectiveRemoteVersions);
  assert.deepEqual(unresolved, { missingOnRemote: ['85', '86'], unknownOnRemote: ['20269999121212'] });
  assert.equal(shouldAllowPendingDrift(unresolved, true), false);

  const pendingOnly = compareMigrationVersions(['085', '086'], ['085']);
  assert.equal(shouldAllowPendingDrift(pendingOnly, true), true);
});

test('loads the checked-in production alias registry', () => {
  assert.deepEqual(
    loadProductionMigrationAliasRegistry('supabase/production-migration-aliases.json', SINGLE_FILE_INVENTORY),
    { aliases: [] },
  );
});

test('selects the requested database URL and optional safe diagnostic flag', () => {
  assert.deepEqual(getDriftCheckConfig(['--environment', 'staging'], {
    STAGING_SUPABASE_DB_URL: 'postgresql://staging',
  }), { environment: 'staging', databaseUrl: 'postgresql://staging', allowPending: false, showRemoteMigrationNames: false });
  assert.deepEqual(getDriftCheckConfig(['--environment', 'production', '--show-remote-migration-names'], {
    PRODUCTION_SUPABASE_DB_URL: 'postgresql://production',
  }), { environment: 'production', databaseUrl: 'postgresql://production', allowPending: false, showRemoteMigrationNames: true });
});

// Phase 0.2 Phase E (PR-A): the production preflight no longer pipes the drift CLI through grep. Trusted main's boundary
// (production-migration-boundary.mjs) evaluates the candidate's migrations (git blobs) with the same evaluateLiveMigrationDrift and
// refuses unknown or unresolved production rows itself; production-migration-authorization.test.mjs proves each refusal.
test('production preflight runs the trusted boundary on the shared evaluator and excludes bypasses and migration repair', () => {
  const workflow = readFileSync('.github/workflows/production-release.yml', 'utf8');
  const boundary = readFileSync('scripts/production-migration-boundary.mjs', 'utf8');
  assert.match(workflow, /run: node scripts\/production-migration-boundary\.mjs preflight/);
  assert.match(boundary, /import \{ classifyPsqlFailure, evaluateLiveMigrationDrift \} from '\.\/check-db-drift\.mjs'/);
  assert.match(boundary, /if \(evaluation\.unknownOnRemote\.length\) refuse\(/);
  assert.doesNotMatch(workflow, /continue-on-error/);
  assert.doesNotMatch(workflow, /migration repair/);
});

const SECRET_URL = 'postgresql://postgres.abcdefghijklmnop:s3cr3t-P%40ss@aws-0-us-east-1.pooler.supabase.com:5432/postgres';

function psqlError(stderr, status = 2) {
  return Object.assign(new Error(`Command failed: psql ${SECRET_URL}`), { status, stderr });
}

test('psql failures are classified into fixed labels that never echo stderr, the URL or credentials', () => {
  const cases = [
    ['psql: error: connection to server at "aws-0-us-east-1.pooler.supabase.com" (3.1.2.3), port 5432 failed: FATAL:  password authentication failed for user "postgres.abcdefghijklmnop"', /authentication failed/],
    ['psql: error: connection to server at "aws-0-us-east-1.pooler.supabase.com" (3.1.2.3), port 5432 failed: FATAL:  Tenant or user not found', /tenant or user not found/],
    ['psql: error: could not translate host name "aws-0-us-east-1.pooler.supabase.com" to address: Name or service not known', /DNS lookup/],
    ['psql: error: connection to server at "h" (1.2.3.4), port 5432 failed: FATAL:  Max client connections reached', /connection limit/],
    ['psql: error: FATAL:  MaxClientsInSessionMode: max clients reached - in Session mode max clients are limited to pool_size', /connection limit/],
    ['psql: error: connection to server at "h" (1.2.3.4), port 5432 failed: SSL error: certificate verify failed', /TLS\/SSL/],
    ['psql: error: connection to server at "h" (1.2.3.4), port 5432 failed: timeout expired', /timed out/],
    ['psql: error: connection to server at "h" (1.2.3.4), port 5432 failed: Connection refused', /refused/],
    ['psql: error: invalid integer value "x" for connection option "port"', /malformed/],
    ['ERROR:  permission denied for schema supabase_migrations', /permission denied/],
    ['ERROR:  relation "supabase_migrations.schema_migrations" does not exist', /does not exist/],
    ['psql: error: connection to server at "h" (1.2.3.4), port 5432 failed: FATAL:  Circuit breaker open: too many authentication errors', /authentication failed|blocked authentication/],
  ];
  for (const [stderr, expected] of cases) {
    const label = classifyPsqlFailure(psqlError(stderr));
    assert.match(label, expected, stderr);
    for (const forbidden of ['pooler.supabase.com', 'abcdefghijklmnop', 's3cr3t', '1.2.3.4', '3.1.2.3', 'postgres://', 'postgresql://']) {
      assert.ok(!label.includes(forbidden), `label leaked ${forbidden}: ${label}`);
    }
  }
  assert.equal(classifyPsqlFailure(Object.assign(new Error('spawn psql ENOENT'), { code: 'ENOENT' })), 'psql is not installed or not on PATH');
  assert.equal(classifyPsqlFailure(psqlError('something new and unexpected', 3)), 'unclassified failure, psql exit 3');
  assert.equal(classifyPsqlFailure(psqlError('', 2)), 'unclassified failure, psql exit 2, no stderr');
  assert.equal(classifyPsqlFailure(undefined), 'unclassified failure, no exit status, no stderr');
});

test('remote migration history reports a safe psql failure category and never the URL or stderr', () => {
  const stderr = `psql: error: connection to server at "aws-0-us-east-1.pooler.supabase.com" (3.1.2.3), port 5432 failed: FATAL:  password authentication failed for user "postgres.abcdefghijklmnop"`;
  assert.throws(
    () => remoteMigrationHistory(SECRET_URL, () => { throw psqlError(stderr); }),
    (error) => {
      assert.match(error.message, /^Unable to read remote migration history with psql \(authentication failed: /);
      for (const forbidden of ['pooler.supabase.com', 'abcdefghijklmnop', 's3cr3t', '3.1.2.3', 'postgresql://']) {
        assert.ok(!error.message.includes(forbidden), `message leaked ${forbidden}`);
      }
      return true;
    },
  );
});

test('remote migration history keeps parse failures distinct from psql connection failures', () => {
  assert.deepEqual(
    remoteMigrationHistory(SECRET_URL, () => '{"version":"241","name":"agent_gateway_schema"}\n'),
    [{ version: '241', name: 'agent_gateway_schema' }],
  );
  assert.throws(() => remoteMigrationHistory(SECRET_URL, () => 'not json\n'), /^Error: Unable to parse remote migration history row\.$/);
  assert.throws(() => remoteMigrationHistory(SECRET_URL, () => '{"version":"1"}\n'), /must include version and name/);
});
