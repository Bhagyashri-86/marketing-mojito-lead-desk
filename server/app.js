
import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form with duplicate submission protection.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};

    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({
        error: 'Name, a valid email and a message are required',
      });
    }

    const leadTeam = TEAMS.includes(team) ? team : 'sales';

    const submissionId =
      typeof submission_id === 'string' && submission_id.trim()
        ? submission_id.trim()
        : null;

    const result = db.prepare(`
      INSERT INTO leads (name, email, phone, message, team, submission_id)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(submission_id)
      WHERE submission_id IS NOT NULL AND submission_id <> ''
      DO NOTHING
    `).run(
      name.trim(),
      email.trim(),
      phone ?? null,
      message.trim(),
      leadTeam,
      submissionId,
    );

    if (result.changes === 0) {
      const existing = db.prepare(
        'SELECT id FROM leads WHERE submission_id = ?'
      ).get(submissionId);

      return res.status(200).json({
        id: Number(existing.id),
        duplicate: true,
      });
    }

    await mailer.send({
      to: email,
      subject: 'Thanks for your enquiry',
      body: `Hi ${name.trim()}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
    });

    res.status(201).json({
      id: Number(result.lastInsertRowid),
    });
  });

  // Dashboard count based on database records and IST boundaries.
  app.get('/api/stats', (req, res) => {
    const now = clock();
    const istNow = new Date(now.getTime() + IST_OFFSET_MS);
    istNow.setUTCHours(0, 0, 0, 0);

    const start = new Date(istNow.getTime() - IST_OFFSET_MS);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

    const { leadsToday } = db.prepare(`
      SELECT COUNT(*) AS leadsToday
      FROM leads
      WHERE created_at >= ? AND created_at < ?
    `).get(start.toISOString(), end.toISOString());

    res.json({ leadsToday });
  });

  // List leads with owner and note count using one database query.
  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);

    const leads = db.prepare(`
      SELECT
        leads.*,
        users.name AS owner_name,
        COUNT(notes.id) AS notes_count
      FROM leads
      LEFT JOIN users ON users.id = leads.owner_id
      LEFT JOIN notes ON notes.lead_id = leads.id
      WHERE ${scope.where}
      GROUP BY leads.id
      ORDER BY leads.created_at DESC
    `).all(...scope.params);

    res.json(leads);
  });

  // Get only leads within the user's access scope.
  app.get('/api/leads/:id', requireUser, (req, res) => {
    const scope = leadScope(req.user);

    const lead = db.prepare(`
      SELECT leads.*
      FROM leads
      WHERE leads.id = ? AND (${scope.where})
    `).get(Number(req.params.id), ...scope.params);

    if (!lead) {
      return res.status(404).json({ error: 'Lead not found' });
    }

    const notes = db.prepare(`
      SELECT
        notes.id,
        notes.content AS text,
        notes.created_at,
        users.name AS author
      FROM notes
      JOIN users ON users.id = notes.author_id
      WHERE notes.lead_id = ?
      ORDER BY notes.created_at
    `).all(lead.id);

    res.json({ ...lead, notes });
  });

  // Add notes only to leads within the user's access scope.
  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();

    if (!text) {
      return res.status(400).json({ error: 'Note text is required' });
    }

    const scope = leadScope(req.user);

    const lead = db.prepare(`
      SELECT leads.id
      FROM leads
      WHERE leads.id = ? AND (${scope.where})
    `).get(Number(req.params.id), ...scope.params);

    if (!lead) {
      return res.status(404).json({ error: 'Lead not found' });
    }

    const result = db.prepare(`
      INSERT INTO notes (lead_id, author_id, body, content)
      VALUES (?, ?, ?, ?)
    `).run(lead.id, req.user.id, text, text);

    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
