-- Local development setup for native PostgreSQL 17. Run once, as the postgres superuser:
--   psql -U postgres -f scripts/dev-db-init.sql
-- It asks for two local passwords; put the same values in your .env.
--
-- Creates the same two-role setup as Neon (D19):
--   agentcompiler_owner  owns the databases and runs migrations (like neondb_owner on Neon)
--   app_user             the restricted role the app's own queries use
-- and two databases: agentcompiler_dev (for npm run dev) and agentcompiler_test (wiped by tests).

\prompt 'Local password for agentcompiler_owner: ' owner_password
\prompt 'Local password for app_user: ' app_password

CREATE ROLE agentcompiler_owner WITH LOGIN PASSWORD :'owner_password';
CREATE ROLE app_user WITH LOGIN PASSWORD :'app_password';

CREATE DATABASE agentcompiler_dev OWNER agentcompiler_owner;
CREATE DATABASE agentcompiler_test OWNER agentcompiler_owner;
