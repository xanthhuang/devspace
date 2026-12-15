import type Database from "better-sqlite3";

interface Migration {
  version: number;
  name: string;
  up(sqlite: Database.Database): void;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "workspace-state",
    up: migrateWorkspaceState,
  },
  {
    version: 2,
    name: "oauth-state",
    up: migrateOAuthState,
  },
  {
    version: 3,
    name: "local-agent-sessions",
    up: migrateLocalAgentSessions,
  },
  {
    version: 4,
    name: "workspace-conversation-bindings",
    up: migrateWorkspaceConversationBindings,
  },
  {
    version: 5,
    name: "local-agent-structured-errors",
    up: migrateLocalAgentStructuredErrors,
  },
  {
    version: 6,
    name: "local-agent-effort-rename",
    up: migrateLocalAgentEffortRename,
  },
  {
    version: 7,
    name: "workspace-recovery-state",
    up: migrateWorkspaceRecoveryState,
  },
  {
    version: 8,
    name: "local-agent-turns",
    up: migrateLocalAgentTurns,
  },
  {
    version: 9,
    name: "local-agent-usage-metering",
    up: migrateLocalAgentUsageMetering,
  },
  {
    version: 10,
    name: "phase1-local-agent-compatibility",
    up: migratePhase1LocalAgentCompatibility,
  },
  {
    version: 11,
    name: "durable-jobs",
    up: migrateDurableJobs,
  },
  {
    version: 12,
    name: "durable-job-coordination",
    up: migrateDurableJobCoordination,
  },
  {
    version: 13,
    name: "local-agent-requests",
    up(sqlite) {
      sqlite.exec(`
        create table local_agent_requests (
          workspace_root text not null,
          request_id_hash text not null,
          fingerprint text not null,
          turn_id integer not null unique references local_agent_turns(id),
          primary key (workspace_root, request_id_hash)
        );
      `);
    },
  },
];

const compatibleHistoricalMigrationNames = new Map<number, ReadonlySet<string>>([
  [5, new Set(["agent-event-outbox"])],
  [7, new Set(["local-agent-terminal-event-outbox"])],
  [8, new Set(["legacy-local-agent-schema-repair"])],
]);

export function migrateDatabase(sqlite: Database.Database): void {
  const migrate = sqlite.transaction(() => {
    sqlite.exec(`
      create table if not exists devspace_schema_migrations (
        version integer primary key,
        name text not null,
        applied_at text not null
      );
    `);

    const appliedRows = sqlite
      .prepare("select version, name from devspace_schema_migrations order by version")
      .all() as Array<{ version: number; name: string }>;
    const migrationsByVersion = new Map(migrations.map((migration) => [migration.version, migration]));
    for (const row of appliedRows) {
      const expected = migrationsByVersion.get(row.version);
      if (!expected) {
        throw new Error(
          `Database migration history is incompatible: version ${row.version} (${JSON.stringify(row.name)}) is unknown to this build.`,
        );
      }
      if (
        row.name !== expected.name
        && !compatibleHistoricalMigrationNames.get(row.version)?.has(row.name)
      ) {
        throw new Error(
          `Database migration history is incompatible: version ${row.version} is recorded as ${JSON.stringify(row.name)}, but this build expects ${JSON.stringify(expected.name)}.`,
        );
      }
    }
    const applied = new Set(appliedRows.map((row) => row.version));
    const recordMigration = sqlite.prepare(
      "insert into devspace_schema_migrations (version, name, applied_at) values (?, ?, ?)",
    );

    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      migration.up(sqlite);
      recordMigration.run(migration.version, migration.name, new Date().toISOString());
    }
  });

  migrate.immediate();
}

function migrateWorkspaceState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_sessions (
      id text primary key,
      root text not null,
      status text not null default 'active',
      mode text not null default 'checkout',
      source_root text,
      base_ref text,
      base_sha text,
      managed text not null default 'false',
      created_at text not null,
      last_used_at text not null
    );

    create index if not exists workspace_sessions_root_idx
      on workspace_sessions(root, last_used_at desc);

    create index if not exists workspace_sessions_status_idx
      on workspace_sessions(status, last_used_at desc);

    create table if not exists loaded_agent_files (
      workspace_session_id text not null,
      path text not null,
      content_hash text not null,
      content text not null,
      loaded_at text not null,
      last_seen_at text not null,
      primary key (workspace_session_id, path),
      foreign key (workspace_session_id)
        references workspace_sessions(id)
        on delete cascade
    );

    create index if not exists loaded_agent_files_path_idx
      on loaded_agent_files(path);
  `);

  addColumnIfMissing(sqlite, "workspace_sessions", "mode", "text not null default 'checkout'");
  addColumnIfMissing(sqlite, "workspace_sessions", "source_root", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "base_ref", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "base_sha", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "managed", "text not null default 'false'");
}

function migrateOAuthState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists oauth_clients (
      client_id text primary key,
      client_json text not null,
      issued_at integer not null
    );

    create index if not exists oauth_clients_issued_at_idx
      on oauth_clients(issued_at desc);

    create table if not exists oauth_access_tokens (
      token_hash text primary key,
      client_id text not null,
      scopes_json text not null,
      expires_at integer not null,
      resource text,
      foreign key (client_id) references oauth_clients(client_id) on delete cascade
    );

    create index if not exists oauth_access_tokens_client_id_idx
      on oauth_access_tokens(client_id);

    create index if not exists oauth_access_tokens_expires_at_idx
      on oauth_access_tokens(expires_at);

    create table if not exists oauth_refresh_tokens (
      token_hash text primary key,
      client_id text not null,
      scopes_json text not null,
      expires_at integer not null,
      resource text,
      foreign key (client_id) references oauth_clients(client_id) on delete cascade
    );

    create index if not exists oauth_refresh_tokens_client_id_idx
      on oauth_refresh_tokens(client_id);

    create index if not exists oauth_refresh_tokens_expires_at_idx
      on oauth_refresh_tokens(expires_at);
  `);
}

function migrateLocalAgentSessions(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists local_agent_sessions (
      id text primary key,
      workspace_id text,
      workspace_root text not null,
      profile_name text not null,
      provider text not null,
      model text,
      effort text,
      provider_session_id text,
      status text not null,
      latest_response text,
      error text,
      created_at text not null,
      updated_at text not null
    );

    create index if not exists local_agent_sessions_workspace_id_idx
      on local_agent_sessions(workspace_id, updated_at desc);

    create index if not exists local_agent_sessions_workspace_root_idx
      on local_agent_sessions(workspace_root, updated_at desc);

    create index if not exists local_agent_sessions_provider_session_id_idx
      on local_agent_sessions(provider_session_id);
  `);

  addColumnIfMissing(sqlite, "local_agent_sessions", "effort", "text");
}

function migrateWorkspaceConversationBindings(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_conversation_bindings (
      conversation_scope_id text not null,
      target_key text not null,
      workspace_session_id text not null,
      created_at text not null,
      last_used_at text not null,
      primary key (conversation_scope_id, target_key),
      foreign key (workspace_session_id)
        references workspace_sessions(id)
        on delete cascade
    );

    create index if not exists workspace_conversation_bindings_workspace_idx
      on workspace_conversation_bindings(workspace_session_id);
  `);
}

function migrateLocalAgentStructuredErrors(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "local_agent_sessions", "error_code", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "error_retryable", "text");
}

function migrateLocalAgentEffortRename(sqlite: Database.Database): void {
  const columns = sqlite.prepare("pragma table_info(local_agent_sessions)").all() as Array<{
    name: string;
  }>;
  const names = new Set(columns.map((column) => column.name));
  if (names.has("effort")) {
    if (names.has("thinking")) {
      sqlite.exec(`
        update local_agent_sessions
        set effort = thinking
        where effort is null and thinking is not null
      `);
    }
    return;
  }
  if (!names.has("thinking")) {
    addColumnIfMissing(sqlite, "local_agent_sessions", "effort", "text");
    return;
  }
  sqlite.exec("alter table local_agent_sessions rename column thinking to effort");
}

function migrateWorkspaceRecoveryState(sqlite: Database.Database): void {
  const workspaceStateExists = sqlite
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'workspace_sessions'")
    .get();
  if (!workspaceStateExists) return;

  addColumnIfMissing(sqlite, "workspace_sessions", "recovery_kind", "text");
}

function migrateLocalAgentTurns(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists local_agent_turns (
      id integer primary key autoincrement,
      agent_id text not null,
      prompt text not null,
      status text not null,
      response text,
      error text,
      error_code text,
      error_retryable text,
      created_at text not null,
      completed_at text,
      foreign key (agent_id) references local_agent_sessions(id) on delete cascade
    );

    create index if not exists local_agent_turns_agent_id_idx
      on local_agent_turns(agent_id, id desc);

    create index if not exists local_agent_turns_status_idx
      on local_agent_turns(status);
  `);
}

function migrateLocalAgentUsageMetering(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists local_agent_usage_metering (
      agent_id text not null,
      turn_id text not null,
      workspace_id text,
      workspace_root text not null,
      profile_name text not null,
      provider text not null,
      model text,
      effort text,
      provider_session_id text,
      meter text not null,
      meter_version text not null,
      complete text not null,
      snapshot_input_tokens integer not null,
      snapshot_output_tokens integer not null,
      snapshot_cache_creation_tokens integer not null,
      snapshot_cache_read_tokens integer not null,
      snapshot_total_tokens integer not null,
      snapshot_total_cost real not null,
      snapshot_models_json text not null,
      delta_input_tokens integer not null,
      delta_output_tokens integer not null,
      delta_cache_creation_tokens integer not null,
      delta_cache_read_tokens integer not null,
      delta_total_tokens integer not null,
      delta_total_cost real not null,
      delta_models_json text not null,
      recorded_at text not null,
      primary key (agent_id, turn_id)
    );

    create index if not exists local_agent_usage_metering_recorded_at_idx
      on local_agent_usage_metering(recorded_at);
    create index if not exists local_agent_usage_metering_profile_idx
      on local_agent_usage_metering(profile_name, recorded_at);
    create index if not exists local_agent_usage_metering_provider_idx
      on local_agent_usage_metering(provider, recorded_at);
    create index if not exists local_agent_usage_metering_session_idx
      on local_agent_usage_metering(provider, provider_session_id, recorded_at);
  `);
}

function migrateAgentEventOutbox(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists agent_event_outbox (
      event_id text primary key,
      transition_key text not null,
      type text not null,
      agent_id text not null,
      workspace_id text,
      workspace_root text not null,
      provider text not null,
      provider_session_id text,
      terminal_status text not null,
      created_at text not null,
      payload_json text not null,
      payload_sha256 text not null,
      delivery_state text not null default 'pending',
      attempts integer not null default 0,
      last_error text,
      delivered_at text
    );

    create unique index if not exists agent_event_outbox_transition_key_idx
      on agent_event_outbox(transition_key);
    create index if not exists agent_event_outbox_delivery_idx
      on agent_event_outbox(delivery_state, created_at);
    create index if not exists agent_event_outbox_agent_idx
      on agent_event_outbox(agent_id, created_at);
  `);
}

function migratePhase1LocalAgentCompatibility(sqlite: Database.Database): void {
  // Historical production builds used versions 7 and 8 for callback schema,
  // while upstream later used them for recovery state and durable turns.
  // Re-run every idempotent schema step without rewriting migration history.
  migrateLocalAgentStructuredErrors(sqlite);
  migrateWorkspaceRecoveryState(sqlite);
  migrateLocalAgentTurns(sqlite);
  migrateLocalAgentUsageMetering(sqlite);
  migrateAgentEventOutbox(sqlite);
}

function migrateDurableJobs(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists durable_jobs (
      id text primary key,
      workspace_id text not null,
      workspace_root text not null,
      command text not null,
      working_directory text not null,
      pid integer,
      pgid integer,
      process_identity text,
      status text not null,
      exit_code integer,
      signal text,
      log_path text not null,
      marker_path text not null,
      created_at integer not null,
      started_at integer,
      ended_at integer,
      max_runtime_seconds integer not null,
      cancellation_requested_at integer,
      cancellation_signal_sent_at integer,
      cancellation_verified_at integer,
      error text,
      result text
    );

    create index if not exists durable_jobs_workspace_root_idx
      on durable_jobs(workspace_root, created_at desc);

    create index if not exists durable_jobs_status_idx
      on durable_jobs(status, created_at desc);
  `);
}

function migrateDurableJobCoordination(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "durable_jobs", "request_id", "text");
  addColumnIfMissing(sqlite, "durable_jobs", "input_identity", "text");
  addColumnIfMissing(sqlite, "durable_jobs", "payload_fingerprint", "text");
  sqlite.exec(`
    create unique index if not exists durable_jobs_root_request_idx
      on durable_jobs(workspace_root, request_id)
      where request_id is not null;

    create index if not exists durable_jobs_root_created_idx
      on durable_jobs(workspace_root, created_at desc, id desc);
  `);
}

function addColumnIfMissing(
  sqlite: Database.Database,
  table: "workspace_sessions" | "local_agent_sessions" | "durable_jobs",
  column: string,
  definition: string,
): void {
  const columns = sqlite.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((existingColumn) => existingColumn.name === column)) return;

  sqlite.exec(`alter table ${table} add column ${column} ${definition}`);
}
