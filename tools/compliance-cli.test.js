'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cli = path.resolve(__dirname, 'compliance-cli');

test('dry-run allowlist add reads contract ID from env config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = path.join(dir, 'contracts.env');
  fs.writeFileSync(config,
    'ALLOWLIST_CONTRACT_ID=CALLOW\nDENYLIST_CONTRACT_ID=CDENY\n' +
    'JURISDICTION_CONTRACT_ID=CJUR\nSTELLAR_NETWORK=testnet\n');

  const result = spawnSync(process.execPath, [
    cli, '--config', config, '--admin', 'GADMIN', '--source', 'admin-key',
    '--dry-run', 'allowlist', 'add', 'GUSER',
  ], { encoding: 'utf8' });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /--id CALLOW/);
  assert.match(result.stdout, /add_to_allowlist/);
  assert.match(result.stdout, /--address GUSER/);
});

test('denylist remove emits the denylist contract invocation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = path.join(dir, 'contracts.json');
  fs.writeFileSync(config, JSON.stringify({
    denylist: { contract_id: 'CDENY' },
  }));

  const result = spawnSync(process.execPath, [
    cli, '--config', config, '--admin', 'GADMIN', '--source', 'admin-key',
    '--dry-run', 'denylist', 'remove', 'GUSER',
  ], { encoding: 'utf8' });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /--id CDENY/);
  assert.match(result.stdout, /remove_from_denylist/);
});

test('jurisdiction set rejects a missing code', () => {
  const result = spawnSync(process.execPath, [
    cli, 'jurisdiction', 'set', 'GUSER',
  ], { encoding: 'utf8' });

  assert.notEqual(result.status, 0);
});

// --- check-address ---

// Writes a fake `stellar` executable that answers `contract invoke` calls
// deterministically based on the contract ID found in the arguments.
function makeFakeStellar(dir, responses) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, 'stellar');
  const table = JSON.stringify(responses);
  fs.writeFileSync(script, `#!${process.execPath}
'use strict';
const responses = ${table};
const args = process.argv.slice(2);
const idIndex = args.indexOf('--id');
const contractId = idIndex >= 0 ? args[idIndex + 1] : '';
const entry = responses[contractId];
if (entry === undefined) {
  process.stderr.write('unknown contract ' + contractId + '\\n');
  process.exit(1);
}
if (entry.error) {
  process.stderr.write(entry.error + '\\n');
  process.exit(1);
}
process.stdout.write(entry.stdout);
`);
  fs.chmodSync(script, 0o755);
  return binDir;
}

function writeAllContractsConfig(dir) {
  const config = path.join(dir, 'contracts.env');
  fs.writeFileSync(config,
    'ALLOWLIST_CONTRACT_ID=CALLOW\nDENYLIST_CONTRACT_ID=CDENY\n' +
    'JURISDICTION_CONTRACT_ID=CJUR\nSTELLAR_NETWORK=testnet\n');
  return config;
}

function runCheckAddress(dir, binDir, config, extraArgs = []) {
  return spawnSync(process.execPath, [
    cli, '--config', config, '--source', 'admin-key',
    ...extraArgs, 'check-address', 'GUSER',
  ], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` },
  });
}

test('check-address reports allowed when every contract is compliant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = writeAllContractsConfig(dir);
  const binDir = makeFakeStellar(dir, {
    CALLOW: { stdout: 'true\n' },
    CDENY: { stdout: 'false\n' },
    CJUR: { stdout: 'true\n' },
  });

  const result = runCheckAddress(dir, binDir, config);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /allowed/i);
  assert.match(result.stdout, /CALLOW/);
  assert.match(result.stdout, /CDENY/);
  assert.match(result.stdout, /CJUR/);
});

test('check-address reports blocked with non-zero exit when a contract is non-compliant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = writeAllContractsConfig(dir);
  const binDir = makeFakeStellar(dir, {
    CALLOW: { stdout: 'true\n' },
    CDENY: { stdout: 'true\n' },
    CJUR: { stdout: 'true\n' },
  });

  const result = runCheckAddress(dir, binDir, config);

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /blocked/i);
  assert.match(result.stdout, /CDENY/);
});

test('check-address prints a per-contract breakdown for mixed results', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = writeAllContractsConfig(dir);
  const binDir = makeFakeStellar(dir, {
    CALLOW: { stdout: 'true\n' },
    CDENY: { stdout: 'false\n' },
    CJUR: { stdout: 'false\n' },
  });

  const result = runCheckAddress(dir, binDir, config);

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /blocked/i);
  const lines = result.stdout.split('\n');
  const allowLine = lines.find((l) => l.includes('CALLOW'));
  const denyLine = lines.find((l) => l.includes('CDENY'));
  const jurLine = lines.find((l) => l.includes('CJUR'));
  assert.ok(allowLine, 'expected a line for CALLOW');
  assert.ok(denyLine, 'expected a line for CDENY');
  assert.ok(jurLine, 'expected a line for CJUR');
  assert.match(allowLine, /compliant|allowed|pass/i);
  assert.match(denyLine, /non-compliant|blocked|fail/i);
  assert.match(jurLine, /non-compliant|blocked|fail/i);
});

test('check-address fails clearly when no contracts are configured', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = path.join(dir, 'contracts.env');
  fs.writeFileSync(config, 'STELLAR_NETWORK=testnet\n');
  const binDir = makeFakeStellar(dir, {});

  const result = runCheckAddress(dir, binDir, config);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no .*contract/i);
});

test('check-address --dry-run prints invoke commands for each configured contract', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-cli-'));
  const config = writeAllContractsConfig(dir);
  const binDir = makeFakeStellar(dir, {});

  const result = runCheckAddress(dir, binDir, config, ['--dry-run']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--id CALLOW/);
  assert.match(result.stdout, /--id CDENY/);
  assert.match(result.stdout, /--id CJUR/);
  assert.match(result.stdout, /--address GUSER/);
});
