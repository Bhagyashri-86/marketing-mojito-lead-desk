import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../server/db.js';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { digestWindow } from '../server/lib/digest.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });

  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();

  const res = await t.request('/api/leads', {
    method: 'POST',
    body: {
      name: 'Test Person',
      email: 'test@mail.example',
      message: 'Hello',
    },
  });

  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();

  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', message: 'Hi' },
  });

  assert.equal(res.status, 400);

  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();

  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

  await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'Hi' },
  });

  const res = await t.request('/api/leads', { userId: 1 });

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);

  await t.close();
});

test('digest window covers the complete previous IST calendar day', () => {
  const now = new Date('2026-12-22T03:30:00.000Z');

  const { ymd, start, end } = digestWindow(now);

  assert.equal(ymd, '2026-12-21');
  assert.equal(start.toISOString(), '2026-12-20T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-12-21T18:29:59.999Z');
});

test('dashboard lead count comes from database for the current IST day', async () => {
  const clock = () => new Date('2026-12-22T03:30:00.000Z');
  const t = await startTestServer({ clock });

  const insert = t.db.prepare(`
    INSERT INTO leads (name, email, message, team, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  insert.run('Morning Lead', 'morning@test.com', 'Hello', 'sales',
    '2026-12-21T20:00:00.000Z');

  insert.run('Late Night Lead', 'night@test.com', 'Hello', 'sales',
    '2026-12-22T17:00:00.000Z');

  insert.run('Previous Day Lead', 'old@test.com', 'Hello', 'sales',
    '2026-12-20T18:00:00.000Z');

  const res = await t.request('/api/stats');

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { leadsToday: 2 });

  await t.close();
});

test('lead listing returns correct owner name and notes count', async () => {
  const t = await startTestServer();

  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const result = t.db.prepare(`
    INSERT INTO leads (name, email, message, team, owner_id)
    VALUES (?, ?, ?, ?, ?)
  `).run('Test Lead', 'lead@test.com', 'Hello', 'sales', 2);

  const leadId = Number(result.lastInsertRowid);

  const insertNote = t.db.prepare(`
    INSERT INTO notes (lead_id, author_id, body, content)
    VALUES (?, ?, ?, ?)
  `);

  insertNote.run(leadId, 1, 'First note', 'First note');
  insertNote.run(leadId, 1, 'Second note', 'Second note');

  const res = await t.request('/api/leads', { userId: 1 });

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].owner_name, 'User 2');
  assert.equal(res.body[0].notes_count, 2);

  await t.close();
});

test('manager can only see leads from their own team', async () => {
  const t = await startTestServer();

  addUser(t.db, { id: 1, role: 'manager', team: 'sales' });

  t.db.prepare(`
    INSERT INTO leads (name, email, message, team)
    VALUES (?, ?, ?, ?)
  `).run('Sales Lead', 'sales@test.com', 'Hello', 'sales');

  t.db.prepare(`
    INSERT INTO leads (name, email, message, team)
    VALUES (?, ?, ?, ?)
  `).run('Accounts Lead', 'accounts@test.com', 'Hello', 'accounts');

  const res = await t.request('/api/leads', { userId: 1 });

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].team, 'sales');

  await t.close();
});

test('manager cannot access or add notes to another team lead', async () => {
  const t = await startTestServer();

  addUser(t.db, { id: 1, role: 'manager', team: 'sales' });

  const result = t.db.prepare(`
    INSERT INTO leads (name, email, message, team)
    VALUES (?, ?, ?, ?)
  `).run('Accounts Lead', 'accounts@test.com', 'Hello', 'accounts');

  const leadId = Number(result.lastInsertRowid);

  const detail = await t.request(`/api/leads/${leadId}`, {
    userId: 1,
  });

  assert.equal(detail.status, 404);

  const note = await t.request(`/api/leads/${leadId}/notes`, {
    method: 'POST',
    userId: 1,
    body: { text: 'Unauthorized note' },
  });

  assert.equal(note.status, 404);

  const noteCount = t.db.prepare(
    'SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?'
  ).get(leadId).n;

  assert.equal(noteCount, 0);

  await t.close();
});


test('migration copies old note body into missing content', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-'));
  const legacyDir = join(tempDir, 'legacy');
  mkdirSync(legacyDir);

  const migrationsDir = join(process.cwd(), 'server', 'migrations');

  const db = openDb(':memory:');

  try {
    // Apply only the old migrations first.
    for (const file of [
      '001_init.sql',
      '002_notes.sql',
      '003_notes_content.sql',
    ]) {
      copyFileSync(
        join(migrationsDir, file),
        join(legacyDir, file)
      );
    }

    migrate(db, legacyDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });

    const lead = db.prepare(`
      INSERT INTO leads (name, email, message, team)
      VALUES (?, ?, ?, ?)
    `).run('Test Lead', 'test@example.com', 'Hello', 'sales');

    const leadId = Number(lead.lastInsertRowid);

    db.prepare(`
      INSERT INTO notes (lead_id, author_id, body)
      VALUES (?, ?, ?)
    `).run(leadId, 1, 'Original note text');

    // Apply the new migration.
    migrate(db);

    const note = db.prepare(
      'SELECT body, content FROM notes WHERE lead_id = ?'
    ).get(leadId);

    assert.equal(note.body, 'Original note text');
    assert.equal(note.content, 'Original note text');
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('duplicate enquiry submission creates only one lead and one email', async () => {
  const t = await startTestServer();

  const enquiry = {
    name: 'Test Person',
    email: 'test@example.com',
    message: 'I need information',
    submission_id: 'unique-test-123',
  };

  const first = await t.request('/api/leads', {
    method: 'POST',
    body: enquiry,
  });

  const second = await t.request('/api/leads', {
    method: 'POST',
    body: enquiry,
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.id, first.body.id);

  const leadCount = t.db.prepare(
    'SELECT COUNT(*) AS n FROM leads'
  ).get().n;

  const emailCount = t.db.prepare(
    'SELECT COUNT(*) AS n FROM outbox'
  ).get().n;

  assert.equal(leadCount, 1);
  assert.equal(emailCount, 1);

  await t.close();
});
