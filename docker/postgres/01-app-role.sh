#!/bin/sh
# Creates the runtime role (DML only after migrations grant it). Runs once on first database init.
# Values are passed as psql variables so quotes in the password cannot break the SQL.
set -eu
APP_PW="$(cat /run/secrets/tenantops_app_db_password)"
psql -v ON_ERROR_STOP=1 -v app_pw="$APP_PW" -v db_name="$POSTGRES_DB" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
SELECT format('CREATE ROLE tenantops_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE', :'app_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tenantops_app')\gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db_name" TO tenantops_app;
SQL
