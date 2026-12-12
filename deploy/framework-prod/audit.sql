-- Run through psql in the same repeatable-read transaction as the exported snapshot.
SELECT json_build_array('db', json_build_object(
    'version', current_setting('server_version_num')::int / 10000,
    'encoding', current_setting('server_encoding'),
    'collation', datcollate, 'ctype', datctype,
    'extensions', (SELECT json_object_agg(extname, extversion) FROM pg_extension),
    'revision', (SELECT json_agg(version_num ORDER BY version_num) FROM public.alembic_version),
    'sequence_count', (SELECT count(*) FROM pg_sequences WHERE schemaname = 'public'),
    'schema', (SELECT md5(string_agg(definition, E'\n' ORDER BY definition COLLATE "C"))
               FROM (
                   SELECT json_build_array(table_name, column_name,
                                           row_number() OVER (PARTITION BY table_name ORDER BY ordinal_position),
                                           udt_name, is_nullable,
                                           column_default, character_maximum_length, numeric_precision,
                                           numeric_scale)::text AS definition
                   FROM information_schema.columns WHERE table_schema = 'public'
                   UNION ALL
                   SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
                   UNION ALL
                   SELECT json_build_array(conrelid::regclass::text, conname, pg_get_constraintdef(oid))::text
                   FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'c'
               ) definitions)
)) FROM pg_database WHERE datname = current_database();

-- PostgreSQL can render equivalent varchar array casts differently after a restore.
-- Hash these definitions separately after normalizing the literal casts.
SELECT json_build_array('checks', conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid))
FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'c';

SELECT json_build_array('totals', coalesce(json_agg(json_build_array(financial_center_id, record_type, amount)
    ORDER BY financial_center_id, record_type COLLATE "C"), '[]'::json))
FROM (SELECT financial_center_id, record_type, sum(amount) AS amount
      FROM public.t_f_budget_fact GROUP BY financial_center_id, record_type) totals;

-- Count each physical table once. The partitioned parent has no storage of its own.
SELECT format('SELECT json_build_array(''tables'', %L, count(*)) FROM ONLY public.%I', relname, relname)
FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
ORDER BY relname
\gexec

SELECT format(
    'SELECT json_build_array(''sequences'', %L, json_build_object(''last'', last_value,
     ''called'', is_called, ''step'', %s, ''max_id'', (SELECT max(%I) FROM %s))) FROM %s',
     s.relname, q.seqincrement, a.attname, d.refobjid::regclass, s.oid::regclass)
FROM pg_class s
JOIN pg_sequence q ON q.seqrelid = s.oid
JOIN pg_depend d ON d.objid = s.oid AND d.classid = 'pg_class'::regclass
                AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
WHERE s.relkind = 'S' AND s.relnamespace = 'public'::regnamespace
ORDER BY s.relname
\gexec
