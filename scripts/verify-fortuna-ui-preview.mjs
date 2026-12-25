import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  FORTUNA_CURRENCIES,
  MAX_MINOR_UNITS,
  formatMinorAmount,
  normalizeContactDraft,
  parseMoneyToMinor,
  summarizeObligations,
  validateObligationDraft
} from '../js/finance/fortuna/preview-domain.mjs';

const read = (path) => readFileSync(path, 'utf8');
const html = read('index.html');
const ui = read('js/finance/fortuna/ui.js');
const api = read('js/finance/fortuna/api.mjs');
const domain = read('js/finance/fortuna/preview-domain.mjs');
const adminPanel = read('js/finance/orchestration/show-admin-panel.js');
const userPanel = read('js/finance/orchestration/show-user-dashboard.js');
const logout = read('js/session/logout.js');
const navigation = read('js/ui/navigation.js');
const sw = read('service-worker.js');
const app = read('js/core/app.js');
const settlementSql = read('supabase/migrations/20261122173537_fortuna_v1_private_ledger_and_owner_api.sql');
const activitySql = read('supabase/migrations/20261123194707_fortuna_owner_activity_history.sql');
const profileLinkSql = read('supabase/migrations/20261123203456_fortuna_link_existing_profiles.sql');
const profileBalanceSql = read('supabase/migrations/20261123211142_fortuna_profile_balance_initial_obligation.sql');
const dependentRoleSql = read('supabase/migrations/20261123221127_fortuna_dependent_classification.sql');
const historyMigrationSql = read('supabase/migrations/20261123233558_fortuna_cuevacoin_history_migration.sql');
const profilesData = read('js/data/profiles.js');
const adminStats = read('js/admin/finance/stats.js');
const adminCharts = read('js/admin/finance/charts.js');
const generalHistory = read('js/admin/finance/historial-general.js');
const withdrawalQueue = read('js/finance/withdrawals/admin-solicitudes-ui.js');
const legacyApp = read('js/legacy-app.js');
const accountStateAdmin = read('js/admin/usuarios-estado.js');
const emailRequestList = read('js/admin/correo-lista.js');
const emailRequestActions = read('js/admin/correo-solicitudes.js');
const employeeRoster = read('js/admin/trabajadoras.js');
const dispatcher = read('supabase/functions/fortuna-dispatch/index.ts');
const settlementApiTest = read('scripts/verify-fortuna-owner-settlement-api.mjs');
const authenticatedE2E = read('scripts/e2e-fortuna-authenticated.mjs');
const authenticatedE2EWorkflow = read('.github/workflows/fortuna-authenticated-e2e.yml');

assert.ok(html.includes('<li id="fortuna-link-item">') && html.includes("loadSection('fortuna')"));
assert.match(adminPanel, /fortuna-link-item/);
assert.match(adminPanel, /fortunaItem[\s\S]{0,100}style\.display = ''/);
assert.match(userPanel, /fortuna-link-item/);
assert.match(userPanel, /usuario\.esDependiente !== true/);
assert.match(html, /id=\"fortuna-only-screen\"/);
assert.ok(userPanel.includes("if (fortunaItem) fortunaItem.style.display = 'none';"));
assert.match(navigation, /seccionesCompartidas/);
assert.match(navigation, /'fortuna'/);
assert.match(navigation, /loadFortunaData/);
assert.match(adminPanel, /resetFortunaPreviewDrafts/);
assert.match(adminPanel, /cuevacoin_admin_last_section/);
assert.match(navigation, /cuevacoin_admin_last_section/);
assert.match(userPanel, /resetFortunaPreviewDrafts/);
assert.match(logout, /resetFortunaPreviewDrafts/);
const signOutAt = logout.indexOf('await window.supabaseClient.auth.signOut()');
for (const reset of ['window.notifPollUsuarioId = null', 'window.notifRealtimeChannel = null', 'window.resetFortunaPreviewDrafts()']) {
  const at = logout.indexOf(reset);
  assert.ok(at >= 0 && at < signOutAt, reset + ' must run before waiting for remote sign-out');
}
assert.match(ui, /window\.resetFortunaPreviewDrafts/);
assert.match(ui, /window\.loadFortunaData/);
assert.match(ui, /summary\.currency \+ ': ' \+ formatMinorAmount/);
assert.match(html, /id="shared-fortuna" class="section hidden fortuna-page" data-fortuna-live="true"/);
const adminStart = html.indexOf('<div id="admin-panel"');
const sharedStart = html.indexOf('<div id="shared-fortuna"');
const adminPrefix = html.slice(adminStart, sharedStart).replace(/<!--[\s\S]*?-->/g, '');
assert.ok(adminStart >= 0 && sharedStart > adminStart, 'Shared FORTUNA view must follow the admin panel');
assert.equal((adminPrefix.split('<div').length - 1) - (adminPrefix.split('</div>').length - 1), 0, 'Shared FORTUNA must be outside the admin panel');
assert.doesNotMatch(html, /id="admin-fortuna"/);
assert.doesNotMatch(html, /Libro personal del propietario autenticado/);
assert.doesNotMatch(html, /Información persistente y privada del propietario autenticado/);
assert.equal((html.match(/data-fortuna-tab="/g) || []).length, 2);

for (const id of [
  'fortuna-contact-dialog',
  'fortuna-contact-form',
  'fortuna-obligation-dialog',
  'fortuna-obligation-form',
  'fortuna-contact-search',
  'fortuna-contact-currency-filter',
  'fortuna-contact-list',
  'fortuna-contact-detail',
  'fortuna-preview-history-list',
  'fortuna-refresh-btn',
  'fortuna-link-profile-dialog',
  'fortuna-link-profile-form',
  'fortuna-profile-query',
  'fortuna-profile-results'
]) {
  assert.ok(html.includes('id="' + id + '"'), 'Missing UI element: ' + id);
}
assert.match(html, /maxlength="120"/);
assert.match(html, /maxlength="40"/);
assert.match(html, /maxlength="1000"/);
assert.match(html, /maxlength="500"/);
assert.match(html, /id="fortuna-new-obligation-btn" class="btn btn-secondary fortuna-icon-action"/);
assert.doesNotMatch(html, /fortuna-obligation-due-date/);
assert.match(html, /aria-live="polite"/);
assert.match(html, /Por cobrar[\s\S]*Por pagar/);
assert.match(html, /CUP[\s\S]*USD[\s\S]*EUR/);
assert.match(html, /ui\.js\?v=172/);
assert.equal(sw.match(/const CACHE_NAME = 'cuevacoin-shell-v(\d+)'/)?.[1], '173');
assert.equal(html.match(/const VERSION_FALLBACK = 'V\.(\d+)'/)?.[1], '173');
assert.equal(app.match(/const VERSION_FALLBACK = 'V\.(\d+)'/)?.[1], '173');
assert.match(sw, /\/js\/finance\/fortuna\/ui\.js\?v=172/);
assert.match(sw, /\/js\/finance\/fortuna\/preview-domain\.mjs/);
assert.match(sw, /\/js\/finance\/fortuna\/api\.mjs/);
assert.match(sw, /event\.request\.mode === 'navigate'[\s\S]*fetch\(event\.request, \{ cache: 'no-store' \}\)/);
assert.match(html, /service-worker\.js\?v=172', \{ updateViaCache: 'none' \}/);
assert.match(html, /show-admin-panel\.js\?v=172/);
assert.match(html, /show-user-dashboard\.js\?v=172/);
assert.match(html, /legacy-app\.js\?v=172/);
assert.match(sw, /legacy-app\.js\?v=172/);
assert.match(legacyApp, /usuarioAnterior\.esDependiente === usuarioActualizado\.esDependiente/);
assert.match(html, /navigation\.js\?v=172/);

// The UI performs no direct requests and uses only the authenticated dispatcher module.
assert.match(ui, /from '\.\/api\.mjs'/);
assert.match(ui, /createContact\(/);
assert.match(ui, /searchFortunaProfiles\(/);
assert.match(ui, /linkFortunaProfileContact\(/);
assert.match(ui, /newContactNeedsObligation/);
assert.match(ui, /direction: 'payable'[\s\S]*currency: 'CUP'[\s\S]*balanceMinor/);
assert.match(ui, /state\.newContactNeedsObligation = false/);
assert.match(api, /balance_minor/);
assert.match(profileBalanceSql, /'balance_minor'/);
assert.match(profileBalanceSql, /public\.perfiles/);
assert.match(profileBalanceSql, /fortuna_ensure_current_book_id/);
assert.doesNotMatch(profileBalanceSql, /UPDATE public\.perfiles|INSERT INTO public\.transacciones/);

assert.match(html, /<dialog id="fortuna-contact-detail" class="fortuna-dialog fortuna-contact-detail"/);
assert.match(ui, /detail\.showModal\(\)/);
assert.match(ui, /detail\.addEventListener\('cancel'/);
assert.match(ui, /button\.dataset\.linkProfileDependent === 'true'/);
assert.match(ui, /profileRow\?\.querySelectorAll\('button'\)\.forEach/);
assert.match(ui, /'Clasificación actual: ' \+ \(profile\.is_dependent \? 'Dependiente' : 'No dependiente'\)/);
assert.match(ui, /const hasNewBalanceToConfirm = linked\.is_new_contact && balanceMinor > 0n/);
assert.match(ui, /no se duplicó ninguna deuda/);
assert.match(api, /typeof item\.is_dependent === 'boolean'/);
assert.match(api, /typeof result\.is_new_contact !== 'boolean'/);
assert.match(api, /setFortunaProfileDependentRole/);
assert.match(api, /set_fortuna_profile_dependent_role/);
assert.match(api, /preview_fortuna_profile_history_migration/);
assert.match(api, /migrate_fortuna_profile_history/);
assert.match(ui, /Importar historial de CuevaCoin/);
assert.match(ui, /previewFortunaProfileHistoryMigration/);
assert.match(ui, /migrateFortunaProfileHistory/);
assert.match(historyMigrationSql, /financial_profile_migrations/);
assert.match(historyMigrationSql, /historical_principal_minor/);
assert.match(historyMigrationSql, /source_kind', 'opening_snapshot_replaced'/);
assert.match(historyMigrationSql, /INSERT INTO fortuna_private\.financial_obligations/);
assert.doesNotMatch(historyMigrationSql, /(?:DELETE FROM|UPDATE) fortuna_private\.financial_(?:events|ledger_entries|obligations|audit)/i);
assert.match(historyMigrationSql, /source_kind', 'balance_reconciliation'/);
assert.match(historyMigrationSql, /source_kind', 'withdrawal_request'/);
assert.match(historyMigrationSql, /fortuna_profile_migration_final_balance_mismatch/);
assert.match(historyMigrationSql, /proteger_saldo_solo_dependientes/);
assert.match(historyMigrationSql, /cuenta_solo_fortuna/);
assert.match(historyMigrationSql, /legacy_history/);
assert.match(profilesData, /esDependiente: perfil\.es_dependiente === true/);
assert.match(adminStats, /es_dependiente', true/);
assert.match(adminCharts, /trabajadora\.es_dependiente/);
assert.match(generalHistory, /trabajadora\.es_dependiente/);
assert.match(withdrawalQueue, /perfiles\.es_dependiente/);
assert.match(accountStateAdmin, /es_dependiente/);
assert.match(emailRequestList, /perfiles\.es_dependiente/);
assert.match(emailRequestActions, /perfilDestino\?\.es_dependiente !== true/);
assert.match(api, /typeof item\.is_fortuna_contact === 'boolean'/);
assert.match(ui, /setFortunaProfileDependentRole\(button\.dataset\.setProfileDependentRole, isDependent\)/);
assert.match(ui, /Quitar de dependientes/);
assert.match(ui, /Marcar dependiente/);
assert.match(dependentRoleSql, /fortuna_set_profile_dependent_role/);
assert.match(dependentRoleSql, /'is_fortuna_contact'/);
assert.match(dependentRoleSql, /api\.set_fortuna_profile_dependent_role/);
assert.match(dispatcher, /set_fortuna_profile_dependent_role: 'set_fortuna_profile_dependent_role'/);
assert.match(employeeRoster, /\.eq\('es_dependiente', true\)/);
assert.match(dependentRoleSql, /ADD COLUMN IF NOT EXISTS es_dependiente boolean NOT NULL DEFAULT false/);
assert.match(dependentRoleSql, /CREATE OR REPLACE FUNCTION fortuna_private\.fortuna_search_profiles/);
assert.match(dependentRoleSql, /'is_dependent', p\.es_dependiente/);
assert.match(dependentRoleSql, /p_is_dependent boolean DEFAULT false/);
assert.match(dependentRoleSql, /SET es_dependiente = p_is_dependent/);
assert.match(dependentRoleSql, /CREATE OR REPLACE FUNCTION public\.proteger_columnas_sensibles_perfil/);
assert.match(dependentRoleSql, /NEW\.es_dependiente := OLD\.es_dependiente/);
assert.match(dependentRoleSql, /v_target\.es_dependiente IS DISTINCT FROM true/);
assert.match(dependentRoleSql, /CREATE OR REPLACE FUNCTION public\.admin_pagar_saldo/);
assert.match(dependentRoleSql, /CREATE OR REPLACE FUNCTION public\.admin_pagar_salarios_individuales/);
const profileLinkBoundary = dependentRoleSql.slice(dependentRoleSql.indexOf('CREATE OR REPLACE FUNCTION fortuna_private.fortuna_link_profile_contact'), dependentRoleSql.indexOf('-- Defense in depth'));
assert.doesNotMatch(profileLinkBoundary, /UPDATE public\.perfiles[\s\S]{0,80}SET saldo|INSERT INTO public\.transacciones/i);
assert.match(navigation, /localStorage\.setItem\('cuevacoin_admin_last_section'/);
assert.match(adminPanel, /localStorage\.getItem\('cuevacoin_admin_last_section'/);
assert.match(ui, /fortuna-settlement-details/);
assert.match(html, /fortuna-link-profile-btn/);
assert.match(html, /fortuna-contact-position \.is-receivable/);
assert.match(ui, /openObligation\(/);
assert.match(ui, /listContacts\(/);
assert.match(ui, /listObligations\(/);
assert.match(ui, /createIdempotencyKey/);
assert.match(ui, /renderSettlementWorkbench/);
assert.match(ui, /previewSettlementDraft/);
assert.match(ui, /confirmSettlementDraft/);
assert.match(ui, /invalidateSettlementPreview/);
assert.match(ui, /settlementPreviewRequest/);
assert.match(ui, /pendingCommit/);
assert.doesNotMatch(ui, /data-settlement-preview/);
assert.match(ui, /data-settlement-commit/);
assert.doesNotMatch(ui, /data-settlement-overage-confirm/);
const simpleConfirm = ui.slice(ui.indexOf('async function confirmSettlementDraft'), ui.indexOf('function renderContactDetail'));
assert.match(simpleConfirm, /await previewSettlementDraft\(\)/);
assert.match(simpleConfirm, /if \(!window\.confirm\(lines\.join/);
assert.ok(simpleConfirm.indexOf('await previewSettlementDraft()') < simpleConfirm.indexOf('window.confirm('));
assert.ok(simpleConfirm.indexOf('window.confirm(') < simpleConfirm.indexOf('idempotencyKey: createIdempotencyKey()'));
assert.match(simpleConfirm, /confirmOverage: overage > 0n && draft.overageConfirmed/);

// Exercise the real settlement controller with mocked server calls (no live money).
async function exerciseSimpleSettlement({ flow = 'cash_received', overage = '500', accepted = true, uncertain = false, previewError = false, stale = false } = {}) {
  const draft = { contactId: 'contact-1', flow, mode: 'fifo', amount: '10', previewLoading: false, commitBusy: false, pendingCommit: null };
  const payload = { contactId: draft.contactId, flow, mode: 'fifo', currency: 'CUP', totalAmountMinor: '1000', requestedAllocations: [] };
  const plan = { total_amount_minor: '1000', currency: 'CUP', allocated_minor: String(1000 - Number(overage)), overage_minor: overage,
    overage_direction: flow === 'cash_received' ? 'payable' : 'receivable', preview_fingerprint: 'fingerprint', allocations: [] };
  const state = { settlementDraft: draft, selectedContactId: draft.contactId, selectedObligations: [], sessionEpoch: 1, settlementPreviewRequest: 0 };
  const events = [], commits = [];
  let fail = uncertain;
  const context = {
    state, settlementPayload: () => payload, renderContactDetail() {}, setStatus() {}, errorMessage: e => e.message,
    selected: () => ({ display_name: 'Persona de prueba' }), formatMinorAmount,
    previewSettlement: async () => { events.push('preview'); if (previewError) throw Error('network'); if (stale) state.sessionEpoch++; return plan; },
    window: { confirm: message => { events.push('confirm'); assert.ok(message.includes('Persona de prueba')); if (overage !== '0') assert.ok(message.includes(flow === 'cash_received' ? 'Nueva deuda que tú le debes' : 'Nueva deuda que te debe')); return accepted; } },
    createIdempotencyKey: () => 'same-key',
    receiveCash: async args => { events.push('received'); commits.push(args); if (fail) { fail = false; throw { retryable: true }; } },
    payContact: async args => { events.push('paid'); commits.push(args); },
    loadContacts: async () => true, loadSelectedObligations: async () => true,
  };
  const controller = ui.slice(ui.indexOf('  function invalidateSettlementPreview'), ui.indexOf('  function renderContactDetail'));
  const run = () => runInNewContext(controller + '\nconfirmSettlementDraft();', context);
  await run();
  if (uncertain) { assert.equal(draft.pendingCommit.uncertain, true); await run(); assert.deepEqual(commits[0], commits[1]); }
  return { events, commits };
}
for (const [options, expected] of [
  [{}, ['preview', 'confirm', 'received']],
  [{ flow: 'cash_paid', overage: '1000' }, ['preview', 'confirm', 'paid']],
  [{ overage: '0' }, ['preview', 'confirm', 'received']],
  [{ accepted: false }, ['preview', 'confirm']],
  [{ previewError: true }, ['preview']],
  [{ stale: true }, ['preview']],
  [{ uncertain: true }, ['preview', 'confirm', 'received', 'received']],
]) {
  const result = await exerciseSimpleSettlement(options);
  assert.deepEqual(result.events, expected);
  for (const args of result.commits) {
    assert.equal(args.confirmOverage, options.overage !== '0');
    assert.equal(args.previewFingerprint, 'fingerprint');
    assert.equal(args.idempotencyKey, 'same-key');
  }
}

assert.match(ui, /STALE_PREVIEW/);
assert.match(ui, /IDEMPOTENCY_CONFLICT/);
assert.match(ui, /sessionEpoch/);
assert.match(api, /functions\.invoke\(EDGE_FUNCTION/);
assert.match(api, /Authorization: 'Bearer ' \+ accessToken/);
assert.match(api, /ALLOWED_OPERATIONS/);
assert.match(api, /validateSettlementPreview/);
assert.match(api, /validateSettlementCommit/);
assert.match(api, /STALE_PREVIEW/);
assert.match(html, /fortuna-settlement-workbench/);
assert.match(html, /fortuna-settlement-confirmation/);
assert.match(html, /id="fortuna-activity-list"/);
assert.match(ui, /listActivity\(/);
assert.match(ui, /renderActivity/);
assert.match(ui, /loadSelectedActivity/);
assert.match(ui, /data-load-more-activity/);
assert.match(api, /list_activity/);
assert.match(dispatcher, /list_activity: 'list_activity'/);
assert.match(activitySql, /CREATE OR REPLACE FUNCTION fortuna_private\.fortuna_list_activity/);
assert.match(activitySql, /CREATE OR REPLACE FUNCTION api\.list_activity/);
assert.match(activitySql, /p_before_occurred_at/);
assert.match(activitySql, /fortuna_get_current_book_id/);
assert.match(activitySql, /ORDER BY e\.occurred_at DESC, e\.id DESC/);
assert.match(activitySql, /REVOKE ALL ON FUNCTION api\.list_activity/);
assert.match(authenticatedE2E, /paginated financial history is owner-scoped/);
assert.match(dispatcher, /fortuna_stale_preview/);
assert.match(dispatcher, /STALE_PREVIEW/);
for (const operation of ['create_contact','open_obligation','list_contacts','list_obligations','preview_settlement','receive_cash','pay_contact']) {
  assert.ok(api.includes("'" + operation + "'"), 'Missing allowlisted API operation ' + operation);
}
assert.doesNotMatch(api, /service_role|serviceRole|fetch\(/i);
assert.doesNotMatch(api, /localStorage|sessionStorage|indexedDB/);
assert.doesNotMatch(ui, /createClient\(|supabaseClient|fetch\(|\.rpc\(|localStorage|sessionStorage|indexedDB|innerHTML/);
assert.match(ui, /replaceChildren\(\)/);
assert.match(ui, /textContent/);
assert.match(domain, /BigInt\(whole\) \* 100n/);

// Exact money parsing, currency allowlist and integer bounds.
assert.deepEqual(FORTUNA_CURRENCIES, ['CUP', 'USD', 'EUR']);
assert.equal(parseMoneyToMinor('125'), '12500');
assert.equal(parseMoneyToMinor('125,5'), '12550');
assert.equal(parseMoneyToMinor('125.05'), '12505');
assert.equal(parseMoneyToMinor('0,01'), '1');
assert.equal(parseMoneyToMinor('92233720368547758.07'), MAX_MINOR_UNITS.toString());
assert.throws(() => parseMoneyToMinor('92233720368547758.08'));
assert.throws(() => parseMoneyToMinor('9'.repeat(21)));
for (const invalid of ['', '0', '0.00', '-1', '+1', '01', '1.234', '1,2.3', '1 000', '1,', '  ', 'NaN']) {
  assert.throws(() => parseMoneyToMinor(invalid), undefined, 'Invalid amount: ' + JSON.stringify(invalid));
}
assert.equal(formatMinorAmount('0'), '0,00');
assert.equal(formatMinorAmount('125050'), '1 250,50');
assert.throws(() => formatMinorAmount('-100'));
assert.throws(() => formatMinorAmount((MAX_MINOR_UNITS + 1n).toString()));

assert.deepEqual(normalizeContactDraft({ name: '  María  ', phone: ' 123 ', notes: ' nota ' }), {
  displayName: 'María', phone: '123', notes: 'nota'
});
assert.throws(() => normalizeContactDraft({ name: '   ' }));
assert.throws(() => normalizeContactDraft({ name: 'x'.repeat(121) }));
assert.throws(() => normalizeContactDraft({ name: 'ok', phone: 'x'.repeat(41) }));
assert.throws(() => normalizeContactDraft({ name: 'ok', notes: 'x'.repeat(1001) }));
assert.deepEqual(validateObligationDraft({
  direction: 'receivable', currency: 'CUP', amount: '12,34', description: ' Préstamo '
}), { direction: 'receivable', currency: 'CUP', amountMinor: '1234', description: 'Préstamo' });
assert.throws(() => validateObligationDraft({ direction: 'receivable', currency: 'GBP', amount: '12', description: 'Concepto' }));
assert.throws(() => validateObligationDraft({ direction: 'payable', currency: 'USD', amount: '0', description: 'Concepto' }));
assert.throws(() => validateObligationDraft({ direction: 'payable', currency: 'EUR', amount: '12', description: ' ' }));

// Any same-currency mixed position remains gross and unnetted.
assert.deepEqual(summarizeObligations([
  { currency: 'CUP', direction: 'receivable', amountMinor: '10000' },
  { currency: 'CUP', direction: 'payable', amountMinor: '4000' },
  { currency: 'USD', direction: 'receivable', amountMinor: '2500' }
]), [
  { currency: 'CUP', receivableMinor: '10000', payableMinor: '4000', mixed: true },
  { currency: 'USD', receivableMinor: '2500', payableMinor: '0', mixed: false }
]);
assert.throws(() => summarizeObligations([
  { currency: 'CUP', direction: 'receivable', amountMinor: MAX_MINOR_UNITS.toString() },
  { currency: 'CUP', direction: 'receivable', amountMinor: '1' }
]), /supera el máximo admitido/);
assert.throws(() => summarizeObligations([
  { currency: 'CUP', direction: 'receivable', amountMinor: '-1' }
]));

// Server settlement remains authoritative: preview fingerprint, stale rejection, overage and idempotency.
assert.match(settlementSql, /CREATE OR REPLACE FUNCTION api\.preview_settlement\([\s\S]*?p_contact_id uuid,[\s\S]*?p_currency_code text,[\s\S]*?p_flow text,[\s\S]*?p_mode text,[\s\S]*?p_total_amount_minor text,[\s\S]*?p_requested_allocations jsonb/);
assert.match(settlementSql, /CREATE OR REPLACE FUNCTION api\.receive_cash\([\s\S]*?p_preview_fingerprint text,[\s\S]*?p_confirm_overage boolean,[\s\S]*?p_idempotency_key text/);
assert.match(settlementSql, /CREATE OR REPLACE FUNCTION api\.pay_contact\([\s\S]*?p_preview_fingerprint text,[\s\S]*?p_confirm_overage boolean,[\s\S]*?p_idempotency_key text/);
assert.match(settlementSql, /pg_catalog\.sha256\(/);
assert.match(settlementSql, /'preview_fingerprint', v_fingerprint/);
assert.match(settlementSql, /IF v_plan->>'preview_fingerprint' <> v_preview_fingerprint THEN\s+RAISE EXCEPTION 'fortuna_stale_preview'/);
assert.match(settlementSql, /ON CONFLICT \(book_id, actor_user_id, idempotency_key\) DO NOTHING/);
assert.match(settlementSql, /IF v_existing_hash <> v_payload_hash THEN\s+RAISE EXCEPTION 'fortuna_idempotency_conflict'/);
assert.match(settlementSql, /IF v_overage > 0 AND p_confirm_overage IS NOT TRUE THEN\s+RAISE EXCEPTION 'fortuna_overage_confirmation_required'/);
assert.match(settlementSql, /INSERT INTO fortuna_private\.financial_events/);
assert.match(settlementSql, /INSERT INTO fortuna_private\.financial_allocations/);
assert.match(settlementSql, /INSERT INTO fortuna_private\.financial_ledger_entries/);
assert.match(dispatcher, /preview_settlement: 'preview_settlement'/);
assert.match(dispatcher, /receive_cash: 'receive_cash'/);
assert.match(dispatcher, /pay_contact: 'pay_contact'/);
assert.match(dispatcher, /search_fortuna_profiles: 'search_fortuna_profiles'/);
assert.match(dispatcher, /link_fortuna_profile_contact: 'link_fortuna_profile_contact'/);
assert.match(profileLinkSql, /CREATE OR REPLACE FUNCTION api\.search_fortuna_profiles/);
assert.match(profileLinkSql, /CREATE OR REPLACE FUNCTION api\.link_fortuna_profile_contact/);
assert.match(profileLinkSql, /p\.estado = 'activo'/);
assert.match(profileLinkSql, /id <> v_actor/);
assert.match(profileLinkSql, /linked_profile_id/);
assert.match(dispatcher, /Authorization: authHeader/);
assert.match(dispatcher, /supabase\.schema\('api'\)\.rpc\(rpc, body\.args\)/);
assert.doesNotMatch(dispatcher, /SUPABASE_SERVICE_ROLE_KEY/);
assert.match(settlementApiTest, /FIFO preview proposes oldest-first allocations and returns a SHA-256 fingerprint/);
assert.match(settlementApiTest, /stale preview detects an intervening settlement/);
assert.match(settlementApiTest, /exact retry replays without duplicates/);
assert.match(authenticatedE2E, /preview_settlement/);
assert.match(authenticatedE2E, /receive_cash/);
assert.match(authenticatedE2E, /pay_contact/);
assert.match(authenticatedE2E, /STALE_PREVIEW/);
assert.match(authenticatedE2E, /overage_direction/);
assert.match(authenticatedE2E, /p_confirm_overage: true/);
assert.match(authenticatedE2EWorkflow, /supabase start/);
assert.match(authenticatedE2EWorkflow, /supabase db reset/);
assert.match(authenticatedE2EWorkflow, /supabase stop --no-backup/);

console.log('PASS — FORTUNA V171 simplified settlement, legacy history migration, dependent-only CuevaCoin boundaries, modal contact detail, paginated activity history, authenticated API client, owner isolation and settlement contracts.');
