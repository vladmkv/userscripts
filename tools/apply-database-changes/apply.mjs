// Applies supabase/migrate-to-row-policies.sql (D65) to the real project and can empty the sync tables.
// Run: node --use-system-ca tools/apply-database-changes/apply.mjs [--go] [--wipe]
//   no flag : read-only. Shows the row counts and whether the row policies are in place.
//   --go    : runs the migration, then shows the state again.
//   --wipe  : (with --go) also deletes every item, mark and change counter of every user. Users, the database id
//             and the schema stay. Never use it after the real data has been loaded.
// Needs SYNC_URL (the project address) and SUPABASE_ACCESS_TOKEN (a personal access token: dashboard, Account,
// Access Tokens). The sign-in variables (SYNC_KEY, SYNC_EMAIL, ...) cannot change tables and are not used.
// SQL goes through the Supabase management API (HTTPS), not a database connection. Nothing is printed except
// counts and OK/FAIL lines.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MIGRATION = new URL('../../supabase/migrate-to-row-policies.sql', import.meta.url);
const API = 'https://api.supabase.com';
const REF_PATTERN = /^https:\/\/([a-z0-9]{10,30})\.supabase\.co\/?$/;

class ApplyError extends Error {}

export function projectRef(url) {
    const match = REF_PATTERN.exec(url ?? '');
    if (!match) throw new ApplyError('SYNC_URL must look like https://<project>.supabase.co');
    return match[1];
}

async function query({ ref, token, apiBase }, sql) {
    let response;
    try {
        response = await fetch(`${apiBase}/v1/projects/${ref}/database/query`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ query: sql })
        });
    } catch (error) {
        throw new ApplyError(`Network error: ${error?.cause?.code ?? error?.message ?? error}`);
    }
    const text = await response.text();
    if (!response.ok) {
        let message = text;
        try {
            message = JSON.parse(text).message ?? text;
        } catch {
            message = text;
        }
        throw new ApplyError(`Management API error (HTTP ${response.status}): ${String(message).slice(0, 200)}`);
    }
    return JSON.parse(text);
}

const STATE_SQL = `
select
  (select count(*) from public.sync_item) as items,
  (select count(*) from public.sync_user) as users_with_counter,
  (select count(*) from pg_policies where schemaname = 'public' and policyname in ('sync_user_own', 'sync_item_own', 'sync_meta_read')) as policies,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef and p.proname <> 'keep_alive') as definer_functions`;

async function readState(connection) {
    const row = (await query(connection, STATE_SQL))[0];
    return {
        items: Number(row.items),
        usersWithCounter: Number(row.users_with_counter),
        policies: Number(row.policies),
        definerFunctions: Number(row.definer_functions)
    };
}

export async function applyChanges({ ref, token, apiBase = API, migrationSql, go = false, wipe = false }) {
    const connection = { ref, token, apiBase };
    const lines = [];
    const before = await readState(connection);
    lines.push(`Before: ${before.items} items, ${before.usersWithCounter} change counters, ${before.policies} of 3 row policies, ${before.definerFunctions} sync functions still running as the owner.`);
    if (!go) {
        lines.push('This was a read-only run, nothing was changed. Run again with --go to apply the migration (add --wipe to delete all items).');
        return { ok: true, lines };
    }
    await query(connection, migrationSql);
    lines.push('Migration ran.');
    if (wipe) {
        await query(connection, 'truncate public.sync_item, public.sync_user');
        lines.push('All items and change counters were deleted.');
    }
    const after = await readState(connection);
    lines.push(`After: ${after.items} items, ${after.usersWithCounter} change counters, ${after.policies} of 3 row policies, ${after.definerFunctions} sync functions running as the owner.`);
    const ok = after.policies === 3 && after.definerFunctions === 0 && (!wipe || after.items === 0);
    lines.push(ok ? 'OK: the row policies are in place.' : 'FAIL: the database does not match the expected state.');
    return { ok, lines };
}

async function main() {
    const args = process.argv.slice(2);
    try {
        const token = process.env.SUPABASE_ACCESS_TOKEN;
        if (!token) throw new ApplyError('Set SUPABASE_ACCESS_TOKEN (dashboard, Account, Access Tokens) in this terminal first.');
        const result = await applyChanges({
            ref: projectRef(process.env.SYNC_URL),
            token,
            migrationSql: readFileSync(MIGRATION, 'utf8'),
            go: args.includes('--go'),
            wipe: args.includes('--wipe')
        });
        console.log(result.lines.join('\n'));
        process.exitCode = result.ok ? 0 : 1;
    } catch (error) {
        if (!(error instanceof ApplyError)) throw error;
        console.error(error.message);
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
