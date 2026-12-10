-- Older migrations retain their original fingerprints. Update active Telegram
-- functions, including versions retained under a new name by later wrappers.
DO $migration$
DECLARE
    definition text;
    updated text;
BEGIN
    FOR definition IN
        SELECT pg_get_functiondef(p.oid)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prokind = 'f'
          AND (starts_with(p.proname, 'veo_telegram_intake') OR starts_with(p.proname, 'veo_intake_notice'))
    LOOP
        updated := replace(replace(replace(definition,
            'https://veochatbot.vercel.app/', 'https://veoworkspace.vercel.app/'),
            'https://veosystem.vercel.app/', 'https://veoworkspace.vercel.app/'),
            '''Open Tokko''', '''Open VEO''');
        IF updated <> definition THEN
            EXECUTE updated;
        END IF;
    END LOOP;
END;
$migration$;
