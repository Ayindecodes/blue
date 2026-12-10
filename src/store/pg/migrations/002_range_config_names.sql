-- Range settings saved before 2026-10-20 for ranges listed without a number prefix were stored
-- under a misread name starting with "- " (e.g. "- Cambodia-Global-MT-18Oct26-Mix-1").
-- Rename them to the real range name; if a row with the real name already exists, keep that one.
DELETE FROM range_configs d
 WHERE d.range_name ~ '^\s*-\s+'
   AND EXISTS (SELECT 1 FROM range_configs c WHERE c.range_name = regexp_replace(d.range_name, '^\s*-\s+', ''));

UPDATE range_configs
   SET range_name = regexp_replace(range_name, '^\s*-\s+', ''), updated_at = now()
 WHERE range_name ~ '^\s*-\s+';
