-- Trigram matching for title-name search ("hollw island" still finds "Hollow Island").
-- pg_trgm is a trusted extension: the database owner may create it.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
