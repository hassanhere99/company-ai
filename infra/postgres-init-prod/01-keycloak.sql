-- Runs once, on the first start of an empty data volume. The application database (company_ai) is created
-- by POSTGRES_DB; Keycloak keeps its own database so a restore of one never touches the other.
CREATE DATABASE keycloak;
