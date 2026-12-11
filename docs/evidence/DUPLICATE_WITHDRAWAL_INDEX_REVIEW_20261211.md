# Duplicate withdrawal index review — 2026-12-11

## Finding

A read-only production catalog review found two exact duplicate unique-index pairs on `public.solicitudes_retiro`:

| Guard | Retained index | Redundant index | Predicate |
| --- | --- | --- | --- |
| Idempotency key | `ux_solicitudes_retiro_idempotency_key` | `solicitudes_retiro_idempotency_key_uidx` | `idempotency_key IS NOT NULL` |
| One pending withdrawal per user | `ux_solicitudes_retiro_un_pendiente_por_usuario` | `solicitudes_retiro_un_pendiente_usuario_uidx` | `estado = 'pendiente'` |

The catalog review reported all four indexes as unique, live, valid, ready, and backed by no constraint. The paired normalized definitions matched. The recheck at `2026-12-11 05:25 UTC` confirmed the same state, and a `06:23 UTC` catalog query reconfirmed `indislive=true`. The current server reports PostgreSQL `17.11`, matching the workflow's pinned native test version. These observations were catalog-only; none inspected withdrawal rows or changed the database.

The same read-only snapshot measured each index at 16 kB (32 kB total for the two redundant indexes). `pg_stat_user_indexes` showed 1 scan on the redundant idempotency index and 648 on the redundant pending index, while the keeper indexes showed 0 each. `pg_stat_database.stats_reset` was null, so these counts have no known measurement window and do not support a rate or a material performance claim. The cleanup's measured storage benefit is small; the proposal removes duplicate maintenance and clears two advisor findings. Synthetic `EXPLAIN` checks now require plans to switch to each retained keeper after removal.

## Other advisor results

The same CuevaCoin advisor refresh at `2026-12-11 05:25 UTC` reported 22 unindexed foreign keys, 29 RLS policies with per-row auth initialization warnings, and 26 multiple-permissive-policy findings. The security advisor reported 12 authenticated-callable `SECURITY DEFINER` functions and leaked-password protection disabled. These are advisor counts, not proof of exploitable access or complete performance impact. The function warnings include intended RPCs and need per-function authorization review before changing grants. The RLS policy findings need semantic and role-matrix tests before rewriting.

Remediation references: [duplicate indexes](https://supabase.com/docs/guides/database/database-linter?lint=0009_duplicate_index), [unindexed foreign keys](https://supabase.com/docs/guides/database/database-linter?lint=0001_unindexed_foreign_keys), [RLS initialization plans](https://supabase.com/docs/guides/database/database-linter?lint=0003_auth_rls_initplan), [multiple permissive policies](https://supabase.com/docs/guides/database/database-linter?lint=0006_multiple_permissive_policies), and [leaked password protection](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection).

## Candidate migration

`supabase/migrations/20261211050912_drop_duplicate_withdrawal_indexes.sql` obtains an `ACCESS EXCLUSIVE` table lock before validating both retained indexes and every duplicate's exact normalized definition. This closes the gap where concurrent DDL could replace an index after validation but before the drop. It refuses unexpected or unusable definitions and indexes attached to constraints. The migration is transactional and rerunnable. A three-second local lock timeout makes it abort if the table is busy. The lock can briefly block reads and writes, so apply only through an approved low-traffic window after CI; [PostgreSQL 17 documents the lock behavior](https://www.postgresql.org/docs/17/sql-dropindex.html). The two retained unique indexes continue to enforce the original guards.

The native PostgreSQL harness adds a synthetic-only fixture and checks row preservation, idempotency and pending-row uniqueness, completed-row predicate behavior, rerun safety, and abort-before-drop behavior for an unexpected duplicate definition. The test table and all test rows exist only in the disposable PostgreSQL instance created by the harness.

## Status and limits

- This remains an unapplied review candidate based on read-only catalog observations; no shared or production database was changed.
- Draft PR #77 is open at `https://github.com/Robvg9/CuevaCoin/pull/77`; the latest lock-hardening change is awaiting native PostgreSQL CI.
- The ledger manifest records this migration as pending and not applied. Local static verification must pass before the next commit.
- The native PostgreSQL 17.11 test and GitHub Actions remain pending because GitHub access is unavailable in this environment and no local PostgreSQL runtime is installed.
- Do not apply the migration until native PostgreSQL CI passes and the normal owner review and release gates are satisfied.
