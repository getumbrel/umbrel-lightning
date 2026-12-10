const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const backend = path.resolve(__dirname, '../apps/backend');
require('module-alias').addPath(backend);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightning-recovery-'));
const proto = name => path.join(backend, 'resources', `${name}.proto`);
Object.assign(process.env, {
  JSON_STORE_FILE: path.join(dir, 'state.json'),
  PROTO_FILE: proto('rpc'),
  ROUTERRPC_PROTO_FILE: proto('routerrpc'),
  WATCHTOWERRPC_PROTO_FILE: proto('watchtowerrpc'),
  WTCLIENTRPC_PROTO_FILE: proto('wtclientrpc'),
});

const {LndError} = require('../apps/backend/models/errors');
const lndService = require('../apps/backend/services/lnd');
const bitcoindLogic = require('../apps/backend/logic/bitcoind');
const lightningLogic = require('../apps/backend/logic/lightning');

const readStore = () => JSON.parse(fs.readFileSync(process.env.JSON_STORE_FILE, 'utf8'));
const writeStore = store => fs.writeFileSync(process.env.JSON_STORE_FILE, JSON.stringify(store));

// Stub only the LND and Bitcoin Core transports; exercise the application's
// real wallet logic and its state file.
let unlockRequests = [], initRequests = [], recoveryInfo, info, initError, server, url;
bitcoindLogic.getStatus = async () => ({operational: true});
// LND is locked until a test provides its info.
lndService.getInfo = async () => {
  if (info) return info;
  throw new LndError('Unable to get lnd information', {details: 'wallet locked, unlock it to enable full RPC access'});
};
lndService.unlockWallet = async (...args) => unlockRequests.push(args);
lndService.initWallet = async options => {
  initRequests.push({...options, recordedBefore: readStore().seedRecoveryInProgress});
  if (initError) throw initError;
};
lndService.generateSeed = async () => ({cipherSeedMnemonic: ['generated', 'seed']});
lndService.getRecoveryInfo = async () => recoveryInfo;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1/lnd/wallet', require('../apps/backend/routes/v1/lnd/wallet'));
  server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  url = `http://127.0.0.1:${server.address().port}/v1/lnd/wallet/create`;
});
after(() => {
  server?.close();
  fs.rmSync(dir, {recursive: true, force: true});
});

const createWallet = body => fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});

test('restoring a seed records an unfinished recovery, a new wallet does not', async () => {
  assert.equal((await createWallet({seed: 'restored seed'})).status, 200);
  assert.deepEqual(initRequests.at(-1).mnemonic, ['restored', 'seed']);
  assert.deepEqual(readStore().seed, ['restored', 'seed']);
  assert.equal(readStore().seedRecoveryInProgress, true);

  assert.equal((await createWallet({})).status, 200);
  assert.deepEqual(readStore().seed, ['generated', 'seed']);
  assert.equal(readStore().seedRecoveryInProgress, false);
});

test('the recovery is recorded before LND starts it and outlives a failed restore', async () => {
  writeStore({});
  initError = new LndError('Unable to initialize wallet');
  assert.notEqual((await createWallet({seed: 'restored seed'})).status, 200);
  initError = undefined;
  assert.equal(initRequests.at(-1).recordedBefore, true);
  assert.equal(readStore().seedRecoveryInProgress, true);
  assert.deepEqual(readStore().seed, []);

  // A new wallet created afterwards starts without a recovery.
  assert.equal((await createWallet({})).status, 200);
  assert.equal(initRequests.at(-1).recordedBefore, true);
  assert.equal(readStore().seedRecoveryInProgress, false);
});

test('unlocking resumes the recovery only while one is unfinished', async () => {
  writeStore({seed: ['restored', 'seed'], seedRecoveryInProgress: true});
  await lightningLogic.unlockWallet('synthetic-password');
  assert.deepEqual(unlockRequests.at(-1), ['synthetic-password', true]);

  for (const store of [{seed: ['restored', 'seed'], seedRecoveryInProgress: false}, {seed: ['existing', 'install']}]) {
    writeStore(store);
    await lightningLogic.unlockWallet('synthetic-password');
    assert.equal(Boolean(unlockRequests.at(-1)[1]), false);
  }

  // A missing state file is an install that has never restored a seed.
  fs.rmSync(process.env.JSON_STORE_FILE);
  await lightningLogic.unlockWallet('synthetic-password');
  assert.equal(Boolean(unlockRequests.at(-1)[1]), false);
});

test('the recovery is forgotten only once LND has finished it and is synced', async t => {
  writeStore({seed: ['restored', 'seed'], seedRecoveryInProgress: true});
  const warn = t.mock.method(console, 'warn', () => {});

  // Still scanning.
  info = {syncedToChain: true};
  recoveryInfo = {recoveryMode: true, recoveryFinished: false, progress: 0.5};
  await lightningLogic.completeSeedRecovery();
  assert.equal(readStore().seedRecoveryInProgress, true);

  // Caught up with a Bitcoin node that is itself behind.
  info = {syncedToChain: false};
  recoveryInfo = {recoveryMode: true, recoveryFinished: true, progress: 1};
  await lightningLogic.completeSeedRecovery();
  assert.equal(readStore().seedRecoveryInProgress, true);
  assert.equal(warn.mock.callCount(), 0);

  // An LND that was unlocked without a recovery window is reported.
  info = {syncedToChain: true};
  recoveryInfo = {recoveryMode: false, recoveryFinished: false, progress: 0};
  await lightningLogic.completeSeedRecovery();
  assert.equal(readStore().seedRecoveryInProgress, true);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /not in recovery mode/);

  recoveryInfo = {recoveryMode: true, recoveryFinished: true, progress: 1};
  await lightningLogic.completeSeedRecovery();
  assert.equal(readStore().seedRecoveryInProgress, false);
  assert.deepEqual(readStore().seed, ['restored', 'seed']);
  assert.equal(warn.mock.callCount(), 1);
  info = undefined;
});

test('wallets without an unfinished recovery are not asked for recovery info', async () => {
  writeStore({seed: ['existing', 'install']});
  lndService.getRecoveryInfo = async () => assert.fail('LND should not be queried');
  await lightningLogic.completeSeedRecovery();
  assert.deepEqual(readStore(), {seed: ['existing', 'install']});
});
