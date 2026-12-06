// Pure, pinned SQL command plans and projections for executable browser/native specimens.
export function checklist() {
  return ({
    id: 'staging-shared-tasks',
    version: '4',
    commands: {
      initialize: ({
        description: 'Create application tables',
        input: { type: 'null' },
        plan: () => [{
          topic: 'checklist',
          input: {
            action: 'migrate',
            statements: [
              'CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL UNIQUE, claimed_by TEXT, done INTEGER NOT NULL DEFAULT 0)',
              'CREATE TABLE IF NOT EXISTS reservations (slot TEXT PRIMARY KEY, holder TEXT NOT NULL)',
            ],
            policies: {
              reservations: {
                insert: 'NEW.holder = actor()',
                delete: 'OLD.holder = actor()',
              },
            },
            events: [{ topic: 'checklist.initialized', payload: {} }],
          },
        }],
      }),
      add: ({
        description: 'Add a task',
        input: { type: 'object', properties: { id: { type: 'integer' }, title: { type: 'string' } }, required: ['id', 'title'] },
        plan: ({ id, title }) => [{
          topic: 'checklist',
          input: {
            statements: [{ sql: 'INSERT INTO tasks (id, title) VALUES (?, ?)', params: [id, title] }],
            events: [{ topic: 'task.added', payload: { id, title } }],
          },
        }],
      }),
      claim: ({
        description: 'Claim a task',
        input: { type: 'integer' },
        plan: id => [{
          topic: 'checklist',
          input: {
            preconditions: [{
              sql: 'SELECT claimed_by IS NULL AND done = 0 FROM tasks WHERE id = ?',
              params: [id],
              code: 'task_unavailable',
            }],
            statements: [{ sql: 'UPDATE tasks SET claimed_by = actor() WHERE id = ?', params: [id] }],
            events: [{ topic: 'task.claimed', payload: { id } }],
          },
        }],
      }),
      finish: ({
        description: 'Finish a task',
        input: { type: 'integer' },
        plan: id => [{
          topic: 'checklist',
          input: {
            preconditions: [{
              sql: 'SELECT claimed_by = actor() AND done = 0 FROM tasks WHERE id = ?',
              params: [id],
              code: 'claim_required',
            }],
            statements: [{ sql: 'UPDATE tasks SET done = 1 WHERE id = ?', params: [id] }],
            events: [{ topic: 'task.finished', payload: { id } }],
          },
        }],
      }),
      reserve: ({
        description: 'Reserve a slot',
        input: { type: 'string', maxLength: 80 },
        plan: slot => [{
          topic: 'checklist',
          input: {
            statements: [{ sql: 'INSERT INTO reservations (slot, holder) VALUES (?, actor())', params: [slot] }],
            events: [{ topic: 'slot.reserved', payload: { slot } }],
          },
        }],
      }),
      cancel: ({
        description: 'Release a slot',
        input: { type: 'string', maxLength: 80 },
        plan: slot => [{
          topic: 'checklist',
          input: {
            preconditions: [{
              sql: 'SELECT holder = actor() FROM reservations WHERE slot = ?',
              params: [slot],
              code: 'holder_required',
            }],
            statements: [{ sql: 'DELETE FROM reservations WHERE slot = ?', params: [slot] }],
            events: [{ topic: 'slot.released', payload: { slot } }],
          },
        }],
      }),
    },
    queries: {
      ready: ({
        description: 'Read catalog size',
        input: { type: 'null' },
        query: view => (view.query('checklist', { sql: 'SELECT count(*) AS c FROM sqlite_master' }))?.rows ?? [[0]],
      }),
      reservations: ({
        description: 'Read reservations',
        input: { type: 'null' },
        query: view => (view.query('checklist', { sql: 'SELECT slot, holder FROM reservations ORDER BY slot' }))?.rows ?? [],
      }),
      board: ({
        description: 'Read board',
        input: { type: 'null' },
        query: view => (view.query('checklist', { sql: 'SELECT id, title, claimed_by, done FROM tasks ORDER BY id LIMIT 200' }))?.rows ?? [],
      }),
      assignment: ({
        description: 'Read assignment',
        input: { type: 'integer' },
        query: (view, id) => ((view.query('checklist', { sql: 'SELECT claimed_by, done FROM tasks WHERE id = ?', params: [id] }))?.rows ?? [])[0] ?? null,
      }),
      tasks: ({
        description: 'Read tasks',
        input: { type: 'null' },
        query: view => (view.query('checklist', { sql: 'SELECT id, title FROM tasks ORDER BY id' }))?.rows ?? [],
      }),
    },
  });
}

export function intake(respondent) {
  if (typeof respondent !== 'string' || !/^[0-9a-f]{3904}$/u.test(respondent)) {
    throw new Error('Private intake requires an ML-DSA-65 respondent identity');
  }
  const ownerCheck = `actor() = '${respondent}'`;
  return ({
    id: 'staging-private-intake',
    version: '4',
    commands: {
      initialize: ({
        description: 'Create intake table',
        input: { type: 'null' },
        plan: () => [{
          topic: 'intake',
          input: {
            action: 'migrate',
            statements: [
              'CREATE TABLE IF NOT EXISTS answer (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0)',
            ],
            policies: {
              answer: {
                insert: ownerCheck,
                update: ownerCheck,
                delete: ownerCheck,
              },
            },
            events: [{ topic: 'intake.initialized', payload: {} }],
          },
        }],
      }),
      submit: ({
        description: 'Submit answer',
        input: { type: 'object', properties: { body: { type: 'string' }, revision: { type: 'integer' } }, required: ['body', 'revision'] },
        plan: ({ body, revision }) => [{
          topic: 'intake',
          input: {
            preconditions: [{
              sql: 'SELECT NOT EXISTS (SELECT 1 FROM answer WHERE id = 1) OR EXISTS (SELECT 1 FROM answer WHERE id = 1 AND revision = ?)',
              params: [revision],
              code: 'revision_conflict',
            }],
            statements: [{
              sql: 'INSERT INTO answer (id, body, revision) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, revision = excluded.revision',
              params: [body, revision + 1],
            }],
            events: [{ topic: 'intake.submitted', payload: { revision: revision + 1 } }],
          },
        }],
      }),
    },
    queries: {
      ready: ({
        description: 'Read catalog size',
        input: { type: 'null' },
        query: view => (view.query('intake', { sql: 'SELECT count(*) AS c FROM sqlite_master' }))?.rows ?? [[0]],
      }),
      answer: ({
        description: 'Read answer',
        input: { type: 'null' },
        query: view => (view.query('intake', { sql: 'SELECT body, revision FROM answer WHERE id = 1' }))?.rows ?? [],
      }),
      summary: ({
        description: 'Read intake aggregate summary',
        input: { type: 'null' },
        query: view => {
          const rows = (view.query('intake', { sql: 'SELECT count(*), coalesce(max(revision), 0) FROM answer' }))?.rows ?? [[0, 0]];
          return rows[0] ?? [0, 0];
        },
      }),
    },
  });
}
