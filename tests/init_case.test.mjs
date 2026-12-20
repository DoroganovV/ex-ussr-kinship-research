// Перенос test_init_case.py: создание дела и сброс с --force без потери данных.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import * as initCase from '../scripts/init_case.mjs';
import { runScript, tempDir } from './helpers.mjs';

const ROW = 'P-0001,Иван,deceased,,,,,,,,,,,,,';

function setup(t) {
  const kase = path.join(tempDir(t), 'case');
  const init = (...extra) => runScript('init_case.mjs', ['--case-dir', kase, '--research-question', 'q', ...extra]);
  const addPerson = () => fs.appendFileSync(path.join(kase, 'person-register.csv'), ROW + '\n', 'utf8');
  const backups = () => (fs.existsSync(kase) ? fs.readdirSync(kase).filter((name) => name.startsWith('init-backup-')).sort() : [])
    .map((name) => path.join(kase, name));
  const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
  return { kase, init, addPerson, backups, read };
}

describe('InitCaseTest', () => {
  test('test_existing_case_is_not_touched_without_force', (t) => {
    const c = setup(t);
    assert.equal(c.init().status, 0);
    c.addPerson();
    const result = c.init();
    assert.equal(result.status, 2, result.stderr);
    assert.ok(c.read(c.kase, 'person-register.csv').includes(ROW));
    assert.deepEqual(c.backups(), []);
  });

  test('test_force_keeps_previous_registers_in_backup', (t) => {
    const c = setup(t);
    assert.equal(c.init().status, 0);
    c.addPerson();
    fs.writeFileSync(path.join(c.kase, 'notes.md'), 'заметки', 'utf8');
    const result = c.init('--force');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!c.read(c.kase, 'person-register.csv').includes(ROW));
    const backups = c.backups();
    assert.equal(backups.length, 1, String(backups));
    assert.ok(result.stdout.includes(backups[0]), result.stdout);
    assert.ok(c.read(backups[0], 'person-register.csv').includes(ROW));
    assert.ok(fs.statSync(path.join(backups[0], 'case-intake.yaml')).isFile());
    assert.equal(c.read(c.kase, 'notes.md'), 'заметки');
  });

  test('test_repeated_force_does_not_overwrite_backup', (t) => {
    const c = setup(t);
    assert.equal(c.init().status, 0);
    c.addPerson();
    assert.equal(c.init('--force').status, 0);
    assert.equal(c.init('--force').status, 0);
    const backups = c.backups();
    assert.equal(backups.length, 2, String(backups));
    assert.ok(backups.some((backup) => c.read(backup, 'person-register.csv').includes(ROW)));
  });

  test('test_force_on_new_directory_makes_no_backup', (t) => {
    const c = setup(t);
    const result = c.init('--force');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(c.backups(), []);
  });

  test('test_backups_are_private_and_force_never_follows_case_file_links', { skip: process.platform === 'win32' && 'POSIX: права и символические ссылки' }, (t) => {
    const c = setup(t);
    assert.equal(c.init().status, 0);
    c.addPerson();
    assert.equal(c.init('--force').status, 0);
    const [backup] = c.backups();
    assert.equal(fs.statSync(backup).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(backup, 'person-register.csv')).mode & 0o777, 0o600);
    const outside = path.join(path.dirname(c.kase), 'outside.csv');
    fs.writeFileSync(outside, 'preserve', 'utf8');
    const register = path.join(c.kase, 'person-register.csv');
    fs.unlinkSync(register);
    fs.symlinkSync(outside, register);
    assert.equal(c.init('--force').status, 2);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'preserve');
    assert.ok(fs.lstatSync(register).isSymbolicLink());
  });

  test('test_backup_failure_prevents_reset', async (t) => {
    const c = setup(t);
    assert.equal(c.init().status, 0);
    c.addPerson();
    const before = fs.readFileSync(path.join(c.kase, 'person-register.csv'));
    const original = initCase.hooks.backupExisting;
    const write = process.stderr.write;
    initCase.hooks.backupExisting = () => { throw new Error('synthetic failure'); };
    process.stderr.write = () => true;
    try {
      assert.equal(await initCase.main(['--case-dir', c.kase, '--research-question', 'q', '--force']), 2);
    } finally {
      initCase.hooks.backupExisting = original;
      process.stderr.write = write;
    }
    assert.deepEqual(fs.readFileSync(path.join(c.kase, 'person-register.csv')), before);
  });
});
