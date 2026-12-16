#!/bin/sh
# Runs once on first init of the Postgres volume. One login role per service, each owning only its
# own schema, so a service cannot read or write another service's tables (database-per-service).
set -eu

create_service_schema() {
  role="$1"
  password="$2"
  schema="$3"
  psql -v ON_ERROR_STOP=1 -v pw="$password" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE ${role} LOGIN PASSWORD :'pw';
CREATE SCHEMA ${schema} AUTHORIZATION ${role};
ALTER ROLE ${role} SET search_path = ${schema};
SQL
}

create_service_schema auth_svc "$AUTH_DB_PASSWORD" auth
create_service_schema import_svc "$IMPORT_DB_PASSWORD" imports
create_service_schema transaction_svc "$TRANSACTION_DB_PASSWORD" transactions
