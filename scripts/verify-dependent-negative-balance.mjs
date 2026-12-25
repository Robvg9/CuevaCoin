import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (path) => fs.readFileSync(path, 'utf8');
const migration = read('supabase/migrations/20261225160000_dependent_negative_balance.sql');
const index = read('index.html');
const adjustment = read('js/legacy-app.js');
const adminCards = read('js/admin/finance/usuarios.js');
const profileHome = read('js/finance/saldo/inicio-usuario.js');
const profileUi = read('js/profile/profile-ui.js');
const workerHistory = read('js/admin/finance/historial-trabajadora.js');
const adminHistory = read('js/admin/finance/historial-general.js');
const userHistory = read('js/finance/history/historial.js');
const serviceWorker = read('service-worker.js');

assert.match(migration, /CHECK \(tipo = ANY \(ARRAY\['deposito'::text, 'retiro'::text, 'prestamo'::text\]\)\)/);
assert.match(migration, /p_tipo = 'prestamo'[\s\S]*v_target\.es_dependiente IS DISTINCT FROM true/);
assert.match(migration, /IF p_tipo = 'retiro' AND v_saldo_despues < 0 THEN/);
assert.match(migration, /IF p_tipo='RETIRO' AND v_after<0 THEN/);
assert.match(migration, /WHEN p_tipo = 'prestamo' THEN 'prestamo_admin'/);
assert.match(migration, /v_target\.saldo<0 AND v_after<0/);
assert.doesNotMatch(migration, /fortuna_private|financial_obligations|open_obligation/i);

assert.match(index, /<option value="prestamo">Préstamo/);
assert.match(index, /id="user-deuda-cueva"/);
assert.match(index, /id="perfil-deuda-cueva"/);
assert.match(adjustment, /p_tipo: tipo/);
assert.match(adjustment, /tipo === 'prestamo'/);
assert.match(adminCards, /usuario-card-deuda/);
assert.match(profileHome, /user-deuda-cueva/);
assert.match(profileUi, /perfil-deuda-cueva/);
assert.match(workerHistory, /case 'prestamo_admin'/);
assert.match(adminHistory, /filters\.type === 'prestamos'/);
assert.match(userHistory, /t\.tipo === 'prestamo_admin'/);
assert.match(serviceWorker, /cuevacoin-shell-v173/);
console.log('[DEPENDENT-DEBT] PASS: loan scope, salary offset, UI debt labels, and Fortuna separation');
