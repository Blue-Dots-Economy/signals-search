import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer } from 'testcontainers';
import postgres from 'postgres';

const IMAGE_TAG = 'signals-search-testpg:16-3.5-pgvector';
let built = false;

async function ensureImage() {
  if (built) return;
  await GenericContainer.fromDockerfile('test/docker', 'Dockerfile.postgres').build(IMAGE_TAG);
  built = true;
}

export async function startPostgres(): Promise<StartedPostgreSqlContainer> {
  await ensureImage();
  return new PostgreSqlContainer(IMAGE_TAG)
    .withDatabase('dpg')
    .withUsername('dpg')
    .withPassword('dpg')
    .start();
}

export function sqlClient(url: string) {
  return postgres(url, { max: 4 });
}

export async function createItemActionsTable(sql: ReturnType<typeof sqlClient>) {
  await sql`CREATE TABLE item_actions (
    partition_network text NOT NULL, action_type text NOT NULL,
    action_id uuid NOT NULL DEFAULT gen_random_uuid(), action_status text NOT NULL,
    source_item_id uuid NOT NULL, target_item_id uuid NOT NULL,
    requirements_snapshot jsonb NOT NULL DEFAULT '{}', remarks text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (partition_network, action_type, action_id))`;
}

/**
 * Signals-DPG's `items` as deployed: partitioned by item_network, then by
 * item_domain, created_by NOT NULL with its foreign key to users. Run
 * runMigrations afterwards: its mirror of Signals-DPG 0059_items_copies adds
 * items.expires_at and the system account that owns every copy.
 */
export async function createPartitionedItems(sql: ReturnType<typeof sqlClient>) {
  await sql`CREATE TABLE IF NOT EXISTS users (
    id uuid PRIMARY KEY, account_type text NOT NULL, age integer,
    created_by text NOT NULL, updated_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS items (
    item_network text NOT NULL, item_domain text NOT NULL, item_type text NOT NULL,
    item_id uuid DEFAULT gen_random_uuid() NOT NULL,
    item_instance_url text NOT NULL, item_schema_url text NOT NULL,
    item_state jsonb NOT NULL DEFAULT '{}'::jsonb, item_private_state text NOT NULL DEFAULT '',
    item_locations jsonb NOT NULL DEFAULT '[]'::jsonb, created_by uuid NOT NULL,
    subject_birth_year smallint, verified_fields text[] NOT NULL DEFAULT '{}',
    lifecycle_status text NOT NULL DEFAULT 'draft', verification_status text NOT NULL DEFAULT 'pending',
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT items_pk PRIMARY KEY (item_network, item_domain, item_type, item_id),
    CONSTRAINT items_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT
  ) PARTITION BY LIST (item_network)`;
}

/** A local network's partitions, named as Signals-DPG's ensureItemPartition does. */
export async function createLocalItemPartition(sql: ReturnType<typeof sqlClient>, network: string, domain: string) {
  const name = (vs: string[]) => `i_p_${vs.map((v) => v.toLowerCase().replace(/[^a-z0-9]+/g, '')).join('_')}`;
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${name([network])} PARTITION OF items FOR VALUES IN ('${network}') PARTITION BY LIST (item_domain)`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${name([network, domain])} PARTITION OF ${name([network])} FOR VALUES IN ('${domain}')`);
}
