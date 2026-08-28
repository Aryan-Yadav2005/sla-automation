/* eslint-disable camelcase */

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.createExtension('pgcrypto', { ifNotExists: true });

  // ---------------------------------------------------------------------
  // leads
  // ---------------------------------------------------------------------
  pgm.createTable('leads', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },

    // external_lead_id is the idempotency key for inbound lead identity: the same
    // prospect/thread must always resolve to the same lead row, never a duplicate.
    external_lead_id: { type: 'text', notNull: true },

    prospect_name: { type: 'text' },
    prospect_email: { type: 'text' },
    company: { type: 'text' },
    source: { type: 'text', notNull: true }, // e.g. "gmail", "typeform", "manual"

    clickup_task_id: { type: 'text' },
    owner_id: { type: 'text' }, // ClickUp user id of the responsible person

    status: { type: 'text', notNull: true, default: 'active' }, // active | cancelled

    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });

  // Same source can reuse an external_lead_id independently of another source.
  pgm.addConstraint('leads', 'leads_source_external_id_unique', {
    unique: ['source', 'external_lead_id'],
  });

  pgm.createIndex('leads', 'clickup_task_id');
  pgm.createIndex('leads', 'prospect_email');

  // ---------------------------------------------------------------------
  // sla_records
  // ---------------------------------------------------------------------
  pgm.createTable('sla_records', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },

    lead_id: {
      type: 'uuid',
      notNull: true,
      references: 'leads',
      onDelete: 'cascade',
    },

    // Idempotency key for the *inbound event* that started this SLA clock. Prevents a
    // redelivered webhook from creating a second SLA record for the same event.
    inbound_event_id: { type: 'text', notNull: true },

    received_at: { type: 'timestamptz', notNull: true },
    deadline_at: { type: 'timestamptz', notNull: true },
    responded_at: { type: 'timestamptz' },
    breached_at: { type: 'timestamptz' },
    response_time_seconds: { type: 'integer' },

    status: {
      type: 'text',
      notNull: true,
      default: 'pending',
      check: "status IN ('pending', 'met', 'breached', 'cancelled')",
    },

    breach_notification_sent: { type: 'boolean', notNull: true, default: false },

    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });

  // The core idempotency guarantee: one inbound event can never create more than
  // one SLA record, even under concurrent/duplicate webhook delivery.
  pgm.addConstraint('sla_records', 'sla_records_inbound_event_unique', {
    unique: ['inbound_event_id'],
  });

  // Worker's hot-path query: find pending SLAs whose deadline has passed.
  pgm.createIndex('sla_records', ['status', 'deadline_at']);
  pgm.createIndex('sla_records', 'lead_id');

  // ---------------------------------------------------------------------
  // processed_response_events — idempotency ledger for human-response webhooks
  // ---------------------------------------------------------------------
  pgm.createTable('processed_response_events', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    response_event_id: { type: 'text', notNull: true },
    sla_record_id: { type: 'uuid', references: 'sla_records', onDelete: 'cascade' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });

  pgm.addConstraint('processed_response_events', 'processed_response_events_unique', {
    unique: ['response_event_id'],
  });

  // ---------------------------------------------------------------------
  // worker_heartbeats — lets the API process report worker health without
  // relying on in-memory state from a different OS process.
  // ---------------------------------------------------------------------
  pgm.createTable('worker_heartbeats', {
    worker_name: { type: 'text', primaryKey: true },
    last_tick_at: { type: 'timestamptz' },
    last_error: { type: 'text' },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });

  pgm.sql(`
    CREATE OR REPLACE FUNCTION set_updated_at()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = now();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);

  pgm.sql(`
    CREATE TRIGGER leads_set_updated_at BEFORE UPDATE ON leads
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);

  pgm.sql(`
    CREATE TRIGGER sla_records_set_updated_at BEFORE UPDATE ON sla_records
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);
};

exports.down = (pgm) => {
  pgm.dropTable('worker_heartbeats');
  pgm.dropTable('processed_response_events');
  pgm.dropTable('sla_records');
  pgm.dropTable('leads');
  pgm.sql('DROP FUNCTION IF EXISTS set_updated_at() CASCADE;');
};
