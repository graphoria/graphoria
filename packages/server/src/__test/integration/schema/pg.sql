-- Canonical integration-test schema — PostgreSQL dialect.
--
-- Statements are separated by a line containing exactly `;;`. A plain `;` split
-- would break the stored-function body, which contains semicolons of its own.
--
-- The same logical schema exists in mysql.sql and mssql.sql. Keep the three in
-- step: a test that passes on one engine and is missing on another is exactly
-- the gap this suite exists to close.

DROP SCHEMA IF EXISTS app CASCADE
;;
DROP SCHEMA IF EXISTS catalog CASCADE
;;
CREATE SCHEMA app
;;
CREATE SCHEMA catalog
;;

-- ============================================================================
-- app — the multi-tenant, relational half
-- ============================================================================

CREATE TABLE app.organizations (
  id           integer PRIMARY KEY,
  name         varchar(100) NOT NULL,
  slug         varchar(100) NOT NULL UNIQUE
)
;;

-- manager_id is the self-referential FK.
CREATE TABLE app.users (
  id              integer PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES app.organizations (id),
  manager_id      integer NULL REFERENCES app.users (id),
  email           varchar(200) NOT NULL,
  display_name    varchar(200) NOT NULL,
  is_active       boolean NOT NULL,
  created_at      timestamp NOT NULL
)
;;

CREATE TABLE app.projects (
  id              integer PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES app.organizations (id),
  owner_id        integer NOT NULL REFERENCES app.users (id),
  name            varchar(200) NOT NULL,
  budget          decimal(12, 2) NULL,
  launched_on     date NULL,
  archived        boolean NOT NULL
)
;;

CREATE TABLE app.tasks (
  id              integer PRIMARY KEY,
  project_id      integer NOT NULL REFERENCES app.projects (id),
  organization_id integer NOT NULL REFERENCES app.organizations (id),
  user_id         integer NULL REFERENCES app.users (id),
  title           varchar(200) NOT NULL,
  notes           text NULL,
  priority        integer NOT NULL,
  estimate_hours  decimal(6, 2) NULL,
  due_at          timestamp NULL,
  completed       boolean NOT NULL
)
;;

CREATE TABLE app.tags (
  id   integer PRIMARY KEY,
  name varchar(100) NOT NULL
)
;;

-- Many-to-many, and the composite primary key.
CREATE TABLE app.task_tags (
  task_id integer NOT NULL REFERENCES app.tasks (id),
  tag_id  integer NOT NULL REFERENCES app.tags (id),
  PRIMARY KEY (task_id, tag_id)
)
;;

-- Deliberately has no primary key.
CREATE TABLE app.activity_log (
  task_id     integer NOT NULL,
  action      varchar(50) NOT NULL,
  occurred_at timestamp NOT NULL
)
;;

CREATE VIEW app.open_tasks AS
  SELECT id, project_id, organization_id, user_id, title, priority
  FROM app.tasks
  WHERE completed = false
;;

-- smallint rather than integer: Bun binds a JS integer as integer, which a
-- smallint argument does not take, so this pins that arguments go as text.
CREATE FUNCTION app.tasks_by_priority(min_priority smallint)
RETURNS TABLE (id integer, title varchar, priority integer)
AS $$
  SELECT t.id, t.title, t.priority
  FROM app.tasks t
  WHERE t.priority >= min_priority
  ORDER BY t.id;
$$ LANGUAGE sql
;;

-- The OUT argument comes first: the input arguments' names must not shift onto it.
CREATE FUNCTION app.quote_amount(OUT total integer, IN flag bit, IN amount integer)
AS $$
  SELECT amount WHERE flag = B'1';
$$ LANGUAGE sql
;;

-- Written by the procedures below; the tests read it back and clear it.
CREATE TABLE app.sp_log (
  id   integer PRIMARY KEY,
  note varchar(50)
)
;;

CREATE PROCEDURE app.sp_log_add(p_id integer)
AS $$
  INSERT INTO app.sp_log (id, note) VALUES (p_id, 'add');
$$ LANGUAGE sql
;;

-- Fails on the second row with a unique violation.
CREATE PROCEDURE app.sp_log_dup()
AS $$
  INSERT INTO app.sp_log (id, note) VALUES (1, 'dup');
  INSERT INTO app.sp_log (id, note) VALUES (1, 'dup');
$$ LANGUAGE sql
;;

CREATE PROCEDURE app.sp_inout(INOUT v integer)
LANGUAGE plpgsql
AS $$
BEGIN
  v := v + 1;
END;
$$
;;

-- Introspection drops an OUT argument of a procedure, so a call has too few arguments.
CREATE PROCEDURE app.sp_out(IN a integer, OUT b integer)
LANGUAGE plpgsql
AS $$
BEGIN
  b := a;
END;
$$
;;

-- With the default, one value is enough for a CALL: sent by position, it is b's.
CREATE PROCEDURE app.sp_out_first(OUT b integer, IN a integer DEFAULT 7)
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO app.sp_log (id) VALUES (a);
  b := a;
END;
$$
;;

-- Two defaults of one type: nothing refuses a value bound to the wrong parameter.
CREATE PROCEDURE app.sp_log_range(p_from integer DEFAULT 1, p_to integer DEFAULT 99)
AS $$
  INSERT INTO app.sp_log (id, note) VALUES (p_from, p_to);
$$ LANGUAGE sql
;;

CREATE FUNCTION app.fn_log_range(p_from integer DEFAULT 1, p_to integer DEFAULT 99)
RETURNS void
AS $$
  INSERT INTO app.sp_log (id, note) VALUES (p_from, p_to);
$$ LANGUAGE sql
;;

-- The arguments are p_from and p_to: the schema drops the @.
CREATE FUNCTION app.fn_log_range_at("@p_from" integer DEFAULT 1, "@p_to" integer DEFAULT 99)
RETURNS void
AS $$
  INSERT INTO app.sp_log (id, note) VALUES ("@p_from", "@p_to");
$$ LANGUAGE sql
;;

-- They log the kind of JSON each argument holds: a JSON string is what a wrong binding gives.
CREATE PROCEDURE app.sp_log_json(p_json json, p_jsonb jsonb)
AS $$
  INSERT INTO app.sp_log (id, note) VALUES (1, json_typeof(p_json) || ' ' || jsonb_typeof(p_jsonb));
$$ LANGUAGE sql
;;

CREATE FUNCTION app.fn_log_json(p_json json, p_jsonb jsonb)
RETURNS void
AS $$
  INSERT INTO app.sp_log (id, note) VALUES (1, json_typeof(p_json) || ' ' || jsonb_typeof(p_jsonb));
$$ LANGUAGE sql
;;

-- Writes a row, then fails.
CREATE PROCEDURE app.sp_log_then_raise(p_id integer)
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO app.sp_log (id, note) VALUES (p_id, 'raise');
  RAISE EXCEPTION 'Order closed';
END;
$$
;;

-- Called outside a transaction (transaction: false). A CALL is one statement,
-- so the failure would still take the row with it: the procedure commits the
-- row first, which only a call outside a transaction may do.
CREATE PROCEDURE app.sp_log_then_raise_free(p_id integer)
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO app.sp_log (id, note) VALUES (p_id, 'raise');
  COMMIT;
  RAISE EXCEPTION 'Order closed';
END;
$$
;;

-- Outlives the 300 ms timeout the tests configure for it.
CREATE PROCEDURE app.sp_log_then_sleep(p_id integer)
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO app.sp_log (id, note) VALUES (p_id, 'sleep');
  PERFORM pg_sleep(5);
END;
$$
;;

CREATE TABLE app.sp_parent (
  id integer PRIMARY KEY
)
;;

-- The foreign key is checked at COMMIT, not when the row is written.
CREATE TABLE app.sp_child (
  id        integer PRIMARY KEY,
  parent_id integer REFERENCES app.sp_parent (id) DEFERRABLE INITIALLY DEFERRED
)
;;

-- Succeeds as a statement; the COMMIT after it is what the server refuses.
CREATE PROCEDURE app.sp_orphan()
AS $$
  INSERT INTO app.sp_child (id, parent_id) VALUES (1, 999);
$$ LANGUAGE sql
;;

-- ============================================================================
-- catalog — type coverage and hostile identifiers
-- ============================================================================

CREATE TABLE catalog.type_showcase (
  id          integer PRIMARY KEY,
  small_int   smallint NULL,
  big_int     bigint NULL,
  decimal_val decimal(10, 3) NULL,
  float_val   double precision NULL,
  char_val    char(5) NULL,
  varchar_val varchar(100) NULL,
  text_val    text NULL,
  bool_val    boolean NULL,
  date_val    date NULL,
  ts_val      timestamp NULL,
  tstz_val    timestamptz NULL,
  json_val    jsonb NULL,
  uuid_val    uuid NULL,
  bytes_val   bytea NULL
)
;;

-- PostgreSQL only: no portable array column in MySQL or SQL Server.
CREATE TABLE catalog.pg_only_types (
  id      integer PRIMARY KEY,
  arr_val text[] NULL
)
;;

-- `order` and `user` are reserved words in at least one supported engine.
CREATE TABLE catalog."order" (
  id       integer PRIMARY KEY,
  "user"   varchar(100) NOT NULL,
  "select" integer NOT NULL
)
;;

CREATE TABLE catalog."MixedCase" (
  "Id"          integer PRIMARY KEY,
  "MixedColumn" varchar(100) NOT NULL
)
;;

CREATE TABLE catalog."space name" (
  id           integer PRIMARY KEY,
  "space col"  varchar(100) NOT NULL
)
;;

CREATE TABLE catalog."categoría" (
  id       integer PRIMARY KEY,
  "descripción" varchar(100) NOT NULL
)
;;

-- ============================================================================
-- Seed data — row counts are asserted by the smoke test, keep them in step
-- with EXPECTED_COUNTS in seed.ts.
-- ============================================================================

INSERT INTO app.organizations (id, name, slug) VALUES
  (1, 'Acme', 'acme'),
  (2, 'Umbrella', 'umbrella')
;;

INSERT INTO app.users (id, organization_id, manager_id, email, display_name, is_active, created_at) VALUES
  (1, 1, NULL, 'ana@acme.test',      'Ana Costa',        true,  TIMESTAMP '2026-01-02 09:00:00'),
  (2, 1, 1,    'brian@acme.test',    'Brian O''Brien',   true,  TIMESTAMP '2026-01-03 09:00:00'),
  (3, 1, 1,    'cleo@acme.test',     'Cleo 100% Ready',  false, TIMESTAMP '2026-01-04 09:00:00'),
  (4, 2, NULL, 'dan@umbrella.test',  'Dan under_score',  true,  TIMESTAMP '2026-01-05 09:00:00'),
  (5, 2, 4,    'eve@umbrella.test',  'Eve back\slash',   true,  TIMESTAMP '2026-01-06 09:00:00'),
  (6, 2, 4,    'finn@umbrella.test', 'Finn; DROP TABLE --', true, TIMESTAMP '2026-01-07 09:00:00')
;;

INSERT INTO app.projects (id, organization_id, owner_id, name, budget, launched_on, archived) VALUES
  (1, 1, 1, 'Apollo',   15000.50, DATE '2026-02-01', false),
  (2, 1, 2, 'Borealis', NULL,     NULL,              true),
  (3, 2, 4, 'Cascade',  9000.00,  DATE '2026-03-15', false)
;;

INSERT INTO app.tasks (id, project_id, organization_id, user_id, title, notes, priority, estimate_hours, due_at, completed) VALUES
  (1,  1, 1, 1,    'Draft spec',        'first pass',       5, 4.50,  TIMESTAMP '2026-04-01 12:00:00', false),
  (2,  1, 1, 2,    'Review spec',       NULL,               3, NULL,  TIMESTAMP '2026-04-02 12:00:00', false),
  (3,  1, 1, 2,    'Ship 100% of it',   'contains 100%',    1, 1.25,  NULL,                            true),
  (4,  1, 1, 3,    'Fix under_score',   'contains _',       4, 2.00,  TIMESTAMP '2026-04-04 12:00:00', false),
  (5,  2, 1, NULL, 'Unassigned task',   NULL,               2, NULL,  NULL,                            false),
  (6,  2, 1, 1,    'Archive cleanup',   'back\slash here',  5, 8.00,  TIMESTAMP '2026-04-06 12:00:00', true),
  (7,  3, 2, 4,    'Umbrella kickoff',  NULL,               5, 3.00,  TIMESTAMP '2026-04-07 12:00:00', false),
  (8,  3, 2, 5,    'Umbrella design',   'draft',            2, 6.00,  NULL,                            false),
  (9,  3, 2, 5,    'Umbrella build',    NULL,               4, 12.00, TIMESTAMP '2026-04-09 12:00:00', false),
  (10, 3, 2, 6,    'Umbrella; DROP --', 'hostile title',    1, NULL,  NULL,                            true)
;;

INSERT INTO app.tags (id, name) VALUES
  (1, 'urgent'),
  (2, '100%'),
  (3, 'under_score'),
  (4, 'back\slash'),
  (5, '; DROP TABLE --')
;;

INSERT INTO app.task_tags (task_id, tag_id) VALUES
  (1, 1), (1, 2), (2, 1), (3, 2), (4, 3), (6, 4), (7, 1), (10, 5)
;;

INSERT INTO app.activity_log (task_id, action, occurred_at) VALUES
  (1, 'created', TIMESTAMP '2026-04-01 08:00:00'),
  (1, 'assigned', TIMESTAMP '2026-04-01 08:05:00'),
  (3, 'completed', TIMESTAMP '2026-04-03 17:00:00')
;;

INSERT INTO catalog.type_showcase
  (id, small_int, big_int, decimal_val, float_val, char_val, varchar_val, text_val,
   bool_val, date_val, ts_val, tstz_val, json_val, uuid_val, bytes_val)
VALUES
  (1, 32000, 9007199254740991, 123.456, 1.5, 'abcde', 'varchar value', 'text value',
   true, DATE '2026-05-01', TIMESTAMP '2026-05-01 10:30:00', TIMESTAMPTZ '2026-05-01 10:30:00+00',
   '{"k": "v"}', '11111111-2222-3333-4444-555555555555', '\x0102'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
;;

INSERT INTO catalog.pg_only_types (id, arr_val) VALUES
  (1, ARRAY['a', 'b']),
  (2, NULL)
;;

INSERT INTO catalog."order" (id, "user", "select") VALUES
  (1, 'ana', 10),
  (2, 'brian', 20)
;;

INSERT INTO catalog."MixedCase" ("Id", "MixedColumn") VALUES
  (1, 'mixed one'),
  (2, 'mixed two')
;;

INSERT INTO catalog."space name" (id, "space col") VALUES
  (1, 'spaced value')
;;

INSERT INTO catalog."categoría" (id, "descripción") VALUES
  (1, 'acentuação')
;;
