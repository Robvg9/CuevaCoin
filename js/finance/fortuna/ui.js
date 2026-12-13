/**
 * FORTUNA v1 — owner-scoped contacts and obligations UI.
 * All persisted data flows through the authenticated Edge dispatcher.
 * The browser never accesses private tables or calculates ledger balances.
 */
import {
  formatMinorAmount,
  parseMoneyToMinor,
  normalizeContactDraft,
  validateObligationDraft,
} from './preview-domain.mjs';
import {
  createContact,
  createIdempotencyKey,
  listContacts,
  listObligations,
  listActivity,
  openObligation,
  previewSettlement,
  receiveCash,
  payContact,
  searchFortunaProfiles,
  linkFortunaProfileContact,
  setFortunaProfileDependentRole,
  previewFortunaProfileHistoryMigration,
  migrateFortunaProfileHistory,
  FortunaApiError,
} from './api.mjs';

function inicializarFortuna() {
  const root = document.getElementById('shared-fortuna');
  if (!root || root.dataset.fortunaReady === 'true') return;
  root.dataset.fortunaReady = 'true';

  const state = {
    contacts: [],
    selectedContactId: null,
    selectedObligations: [],
    activityItems: [],
    activityHasMore: false,
    activityCursor: null,
    loadingActivity: false,
    activityRequest: 0,
    loadingContacts: false,
    loadingObligations: false,
    sessionEpoch: 0,
    obligationRequest: 0,
    pendingContact: null,
    pendingObligation: null,
    settlementDraft: null,
    settlementPreviewRequest: 0,
    newContactNeedsObligation: false,
    migrationBusy: false,
  };
  const byId = (id) => root.querySelector('#' + id);
  const contactDialog = byId('fortuna-contact-dialog');
  const obligationDialog = byId('fortuna-obligation-dialog');
  const linkProfileDialog = byId('fortuna-link-profile-dialog');
  const linkProfileForm = byId('fortuna-link-profile-form');
  const profileResults = byId('fortuna-profile-results');
  const contactForm = byId('fortuna-contact-form');
  const obligationForm = byId('fortuna-obligation-form');
  const list = byId('fortuna-contact-list');
  const detail = byId('fortuna-contact-detail');
  const history = byId('fortuna-preview-history-list');
  const activity = byId('fortuna-activity-list');
  const search = byId('fortuna-contact-search');
  const currencyFilter = byId('fortuna-contact-currency-filter');
  const status = byId('fortuna-session-status');

  if (![contactDialog, obligationDialog, linkProfileDialog, linkProfileForm, profileResults, contactForm, obligationForm, list, detail, history, search, currencyFilter, status].every(Boolean)) {
    console.error('[FORTUNA] Markup incompleto; no se inicializó la interfaz.');
    return;
  }

  const el = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text);
    return element;
  };
  const setStatus = (message) => { status.textContent = message; };
  const selected = () => state.contacts.find((item) => item.contact_id === state.selectedContactId) ?? null;
  const closeDialog = (dialog) => { if (dialog.open) dialog.close(); };
  const openDialog = (dialog, focusId) => {
    if (typeof dialog.showModal !== 'function') {
      setStatus('Este navegador no admite diálogos accesibles. Actualízalo para continuar.');
      return;
    }
    dialog.showModal();
    byId(focusId)?.focus();
  };
  const safeMinor = (value) => {
    const text = String(value ?? '0');
    return /^[0-9]+$/.test(text) ? BigInt(text) : 0n;
  };
  const formatTotal = (minor) => {
    const value = BigInt(minor);
    const whole = (value / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return whole + ',' + (value % 100n).toString().padStart(2, '0');
  };
  const activateTab = (key) => {
    const tab = root.querySelector('[data-fortuna-tab="' + key + '"]');
    const panel = root.querySelector('[data-fortuna-panel="' + key + '"]');
    if (!tab || !panel) return;
    root.querySelectorAll('[data-fortuna-tab]').forEach((item) => {
      const active = item === tab;
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-selected', active ? 'true' : 'false');
      item.tabIndex = active ? 0 : -1;
    });
    root.querySelectorAll('[data-fortuna-panel]').forEach((item) => { item.hidden = item !== panel; });
  };

  function contactCurrencies(contact) {
    return Array.isArray(contact?.currencies) ? contact.currencies : [];
  }

  function renderBalance(container, summary) {
    const line = el('div', 'fortuna-contact-position');
    const receivable = el('div', 'is-receivable');
    receivable.append(el('span', '', 'Te debe'));
    receivable.append(el('strong', '', summary.currency + ': ' + formatMinorAmount(String(safeMinor(summary.te_debe_minor)))));
    const payable = el('div', 'is-payable');
    payable.append(el('span', '', 'Le debes'));
    payable.append(el('strong', '', summary.currency + ': ' + formatMinorAmount(String(safeMinor(summary.le_debes_minor)))));
    line.append(receivable, payable);
    container.append(line);
  }

  function getFilteredContacts() {
    const term = search.value.trim().toLocaleLowerCase();
    const currency = currencyFilter.value;
    return state.contacts
      .filter((contact) => {
        const matchesText = !term || (String(contact.display_name ?? '') + ' ' + String(contact.phone ?? '')).toLocaleLowerCase().includes(term);
        const matchesCurrency = !currency || contactCurrencies(contact).some((item) => item.currency === currency);
        return matchesText && matchesCurrency;
      })
      .slice();
  }

  function renderContacts() {
    list.replaceChildren();
    const contacts = getFilteredContacts();
    byId('fortuna-draft-contact-count').textContent =
      state.contacts.length + (state.contacts.length === 1 ? ' contacto' : ' contactos');

    if (state.loadingContacts && !state.contacts.length) {
      list.append(el('div', 'fortuna-empty-state', 'Consultando tu libro…'));
      return;
    }
    if (!contacts.length) {
      const empty = el('div', 'fortuna-empty-state');
      empty.append(el('span', '', '👤'));
      empty.append(el('h3', '', state.contacts.length ? 'No hay coincidencias' : 'Todavía no tienes contactos'));
      empty.append(el('p', '', state.contacts.length
        ? 'Cambia el texto o el filtro de moneda.'
        : 'Crea un contacto para registrar a quién le debes o quién te debe.'));
      list.append(empty);
      return;
    }

    for (const contact of contacts) {
      const card = el('article', 'fortuna-contact-card');
      const heading = el('div', 'fortuna-contact-card-head');
      heading.append(el('h3', '', contact.display_name || 'Contacto'));
      card.append(heading);
      if (contact.phone) card.append(el('small', '', contact.phone));

      const summaries = contactCurrencies(contact);
      if (summaries.length) summaries.forEach((summary) => renderBalance(card, summary));
      else card.append(el('small', '', 'Sin obligaciones abiertas'));

      const open = el('button', 'btn btn-secondary', 'Abrir ficha');
      open.type = 'button';
      open.dataset.openContact = contact.contact_id;
      card.append(open);
      list.append(card);
    }
  }

  function ensureSettlementDraft(contact) {
    if (state.settlementDraft?.contactId === contact.contact_id) return state.settlementDraft;
    const firstCurrency = contactCurrencies(contact).find((item) => ['CUP', 'USD', 'EUR'].includes(item.currency))?.currency;
    state.settlementDraft = {
      contactId: contact.contact_id,
      currency: firstCurrency || 'CUP',
      flow: 'cash_received',
      mode: 'fifo',
      amount: '',
      manualAllocations: Object.create(null),
      preview: null,
      previewKey: null,
      previewLoading: false,
      overageConfirmed: false,
      pendingCommit: null,
      commitBusy: false,
    };
    return state.settlementDraft;
  }

  function eligibleSettlementObligations(draft) {
    const direction = draft.flow === 'cash_received' ? 'receivable' : 'payable';
    return state.selectedObligations.filter((item) =>
      item.currency === draft.currency && item.direction === direction);
  }

  function renderManualSettlementAllocations(container, draft, locked) {
    container.replaceChildren();
    const obligations = eligibleSettlementObligations(draft);
    if (!obligations.length) {
      container.append(el('p', 'fortuna-empty-state', 'No hay obligaciones abiertas de esta moneda y dirección. Si continúas, todo el importe quedará como exceso y requerirá confirmación expresa.'));
      return;
    }
    for (const obligation of obligations) {
      const field = el('label', 'fortuna-form-field');
      field.append(el('span', '', obligation.description + ' · Pendiente: '
        + formatMinorAmount(obligation.remaining_minor) + ' ' + obligation.currency));
      const input = el('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      input.maxLength = 24;
      input.autocomplete = 'off';
      input.placeholder = 'Importe a asignar';
      input.value = draft.manualAllocations[obligation.obligation_id] || '';
      input.dataset.settlementAllocation = obligation.obligation_id;
      input.disabled = locked;
      field.append(input);
      container.append(field);
    }
  }

  function settlementPayload(draft) {
    const totalAmountMinor = parseMoneyToMinor(draft.amount);
    const requestedAllocations = draft.mode === 'manual'
      ? eligibleSettlementObligations(draft)
        .map((obligation) => {
          const raw = String(draft.manualAllocations[obligation.obligation_id] || '').trim();
          return raw ? {
            obligation_id: obligation.obligation_id,
            amount_minor: parseMoneyToMinor(raw),
          } : null;
        })
        .filter(Boolean)
        .sort((left, right) => left.obligation_id.localeCompare(right.obligation_id))
      : [];
    return {
      contactId: draft.contactId,
      currency: draft.currency,
      flow: draft.flow,
      mode: draft.mode,
      totalAmountMinor,
      requestedAllocations,
    };
  }

  function renderSettlementWorkbench(contact) {
    const draft = ensureSettlementDraft(contact);
    const locked = draft.commitBusy || Boolean(draft.pendingCommit);
    const panel = el('section', 'fortuna-settlement-workbench');
    panel.append(el('h4', '', 'Registrar pago o deuda'));

    const fields = el('div', 'fortuna-contact-position');
    const flowField = el('label', 'fortuna-form-field');
    flowField.append(el('span', '', 'Movimiento'));
    const flow = el('select');
    flow.dataset.settlementField = 'flow';
    flow.disabled = locked;
    for (const [value, label] of [['cash_received', 'Me entregó dinero'], ['cash_paid', 'Le entregué dinero']]) {
      const option = el('option', '', label);
      option.value = value;
      flow.append(option);
    }
    flow.value = draft.flow;
    flowField.append(flow);

    const currencyField = el('label', 'fortuna-form-field');
    currencyField.append(el('span', '', 'Moneda'));
    const currency = el('select');
    currency.dataset.settlementField = 'currency';
    currency.disabled = locked;
    for (const code of ['CUP', 'USD', 'EUR']) {
      const option = el('option', '', code);
      option.value = code;
      currency.append(option);
    }
    currency.value = draft.currency;
    currencyField.append(currency);

    const modeField = el('label', 'fortuna-form-field');
    modeField.append(el('span', '', 'Forma de asignar'));
    const mode = el('select');
    mode.dataset.settlementField = 'mode';
    mode.disabled = locked;
    for (const [value, label] of [['fifo', 'Automática · más antigua primero (FIFO)'], ['manual', 'Manual · elegir obligaciones']]) {
      const option = el('option', '', label);
      option.value = value;
      mode.append(option);
    }
    mode.value = draft.mode;
    modeField.append(mode);

    const amountField = el('label', 'fortuna-form-field');
    amountField.append(el('span', '', 'Importe'));
    const amount = el('input');
    amount.type = 'text';
    amount.inputMode = 'decimal';
    amount.maxLength = 24;
    amount.autocomplete = 'off';
    amount.placeholder = 'Ej. 1250,50';
    amount.value = draft.amount;
    amount.dataset.settlementField = 'amount';
    amount.disabled = locked;
    amountField.append(amount);
    fields.append(flowField, amountField);
    panel.append(fields);
    const options = el('details', 'fortuna-settlement-details');
    options.open = draft.mode === 'manual';
    options.append(el('summary', '', 'Cambiar moneda o reparto'));
    const settings = el('div', 'fortuna-contact-position');
    settings.append(currencyField, modeField);
    const manualList = el('div', 'fortuna-obligation-list');
    manualList.dataset.settlementManualList = 'true';
    manualList.hidden = draft.mode !== 'manual';
    if (draft.mode === 'manual') renderManualSettlementAllocations(manualList, draft, locked);
    options.append(settings, manualList);
    panel.append(options);
    const notice = el('p', 'fortuna-dialog-note', draft.notice || '');
    notice.dataset.settlementNotice = 'true';
    notice.setAttribute('role', 'status');
    panel.append(notice);
    const actions = el('div', 'fortuna-dialog-actions');
    const save = el('button', 'btn btn-primary');
    save.type = 'button';
    save.dataset.settlementSave = 'true';
    save.disabled = draft.previewLoading || draft.commitBusy;
    save.textContent = draft.pendingCommit?.uncertain ? 'Reintentar el mismo movimiento'
      : draft.commitBusy ? 'Guardando…' : draft.previewLoading ? 'Comprobando…' : 'Guardar en ' + draft.currency;
    actions.append(save);
    panel.append(actions);
    if (draft.pendingCommit?.uncertain) {
      panel.append(el('p', 'fortuna-server-note', 'No recibimos respuesta. Reintenta aquí para evitar duplicar el movimiento.'));
    }
    return panel;
  }

  function invalidateSettlementPreview(draft) {
    if (!draft || draft.pendingCommit) return;
    state.settlementPreviewRequest += 1;
    draft.preview = null;
    draft.previewKey = null;
    draft.previewLoading = false;
    draft.overageConfirmed = false;
    draft.notice = '';
    byId('fortuna-payment-confirm')?.close();
    const notice = detail.querySelector('[data-settlement-notice]');
    if (notice) notice.textContent = '';
    const save = detail.querySelector('[data-settlement-save]');
    if (save) {
      save.disabled = false;
      save.textContent = 'Guardar en ' + draft.currency;
    }
  }

  function askSettlementConfirmation(contact, plan) {
    const dialog = el('dialog', 'fortuna-dialog');
    dialog.id = 'fortuna-payment-confirm';
    dialog.setAttribute('aria-label', 'Confirmar movimiento');
    const form = el('form');
    form.method = 'dialog';
    const name = contact.display_name || 'Esta persona';
    const money = value => formatMinorAmount(value) + ' ' + plan.currency;
    const received = plan.flow === 'cash_received';
    form.append(el('h3', '', '¿Guardar este movimiento?'));
    form.append(el('strong', '', received
      ? name + ' te entregó ' + money(plan.total_amount_minor) + '.'
      : 'Le entregaste ' + money(plan.total_amount_minor) + ' a ' + name + '.'));
    if (BigInt(plan.allocated_minor) > 0n) {
      form.append(el('p', '', money(plan.allocated_minor) + (received
        ? ' se descontarán de lo que te debe.' : ' se descontarán de lo que le debes.')));
    }
    if (BigInt(plan.overage_minor) > 0n) {
      form.append(el('p', 'fortuna-server-note', 'Se anotará una nueva deuda. ' +
        (plan.overage_direction === 'payable' ? 'Le deberás ' + money(plan.overage_minor) + ' a ' + name
          : name + ' te deberá ' + money(plan.overage_minor)) + '.'));
    }
    const actions = el('div', 'fortuna-dialog-actions');
    const cancel = el('button', 'btn btn-secondary', 'Cancelar');
    cancel.type = 'button';
    cancel.addEventListener('click', () => dialog.close());
    const yes = el('button', 'btn btn-primary', 'Sí, guardar');
    yes.type = 'submit';
    yes.value = 'save';
    actions.append(cancel, yes);
    form.append(actions);
    dialog.append(form);
    document.body.append(dialog);
    return new Promise((resolve, reject) => {
      dialog.addEventListener('close', () => {
        dialog.remove();
        resolve(dialog.returnValue === 'save');
      }, { once: true });
      try { dialog.showModal(); } catch (error) { dialog.remove(); reject(error); }
    });
  }

  function settlementNotice(draft, message) {
    draft.notice = message;
    const notice = detail.querySelector('[data-settlement-notice]');
    if (notice) notice.textContent = message;
    setStatus(message);
  }

  async function previewSettlementDraft() {
    const draft = state.settlementDraft;
    if (!draft || draft.pendingCommit || draft.previewLoading || draft.commitBusy) return;
    let payload;
    try {
      payload = settlementPayload(draft);
    } catch (error) {
      settlementNotice(draft, error.message || 'Revisa el importe.');
      detail.querySelector('[data-settlement-field="amount"]')?.focus();
      return;
    }
    const request = ++state.settlementPreviewRequest;
    const epoch = state.sessionEpoch;
    const payloadKey = JSON.stringify(payload);
    draft.preview = null;
    draft.previewKey = null;
    draft.overageConfirmed = false;
    draft.previewLoading = true;
    settlementNotice(draft, '');
    const save = detail.querySelector('[data-settlement-save]');
    if (save) { save.disabled = true; save.textContent = 'Comprobando…'; }
    try {
      const plan = await previewSettlement(payload);
      if (epoch !== state.sessionEpoch || request !== state.settlementPreviewRequest
        || state.settlementDraft !== draft || draft.contactId !== state.selectedContactId
        || JSON.stringify(settlementPayload(draft)) !== payloadKey) return;
      const contact = selected();
      if (!contact || !detail.open || !await askSettlementConfirmation(contact, plan)) return;
      if (epoch !== state.sessionEpoch || request !== state.settlementPreviewRequest
        || state.settlementDraft !== draft || selected() !== contact || !detail.open
        || JSON.stringify(settlementPayload(draft)) !== payloadKey) return;
      draft.preview = plan;
      draft.previewKey = payloadKey;
      draft.overageConfirmed = BigInt(plan.overage_minor) > 0n;
      draft.previewLoading = false;
      await confirmSettlementDraft();
    } catch (error) {
      if (epoch !== state.sessionEpoch || request !== state.settlementPreviewRequest || state.settlementDraft !== draft) return;
      settlementNotice(draft, errorMessage(error));
    } finally {
      if (epoch === state.sessionEpoch && request === state.settlementPreviewRequest && state.settlementDraft === draft) {
        draft.previewLoading = false;
        if (save && save.isConnected) { save.disabled = false; save.textContent = 'Guardar en ' + draft.currency; }
      }
    }
  }

  async function confirmSettlementDraft() {
    const draft = state.settlementDraft;
    if (!draft || draft.commitBusy) return;
    let pending = draft.pendingCommit;
    if (!pending) {
      let payload;
      try {
        payload = settlementPayload(draft);
      } catch (error) {
        setStatus(errorMessage(error));
        return;
      }
      if (!draft.preview || draft.previewKey !== JSON.stringify(payload)) {
        setStatus('Los datos cambiaron. Pulsa Guardar para comprobar el importe.');
        invalidateSettlementPreview(draft);
        renderContactDetail();
        return;
      }
      const overage = BigInt(draft.preview.overage_minor);
      if (overage > 0n && !draft.overageConfirmed) {
        setStatus('Debes confirmar expresamente la obligación que se creará por el exceso.');
        return;
      }
      pending = {
        payload,
        previewFingerprint: draft.preview.preview_fingerprint,
        confirmOverage: overage > 0n && draft.overageConfirmed,
        idempotencyKey: createIdempotencyKey(),
        uncertain: false,
      };
      draft.pendingCommit = pending;
    }

    const epoch = state.sessionEpoch;
    draft.commitBusy = true;
    renderContactDetail();
    try {
      const commitArgs = {
        ...pending.payload,
        previewFingerprint: pending.previewFingerprint,
        confirmOverage: pending.confirmOverage,
        idempotencyKey: pending.idempotencyKey,
      };
      if (pending.payload.flow === 'cash_received') await receiveCash(commitArgs);
      else await payContact(commitArgs);
      if (epoch !== state.sessionEpoch || state.settlementDraft !== draft) return;
      draft.pendingCommit = null;
      draft.preview = null;
      state.settlementDraft = null;
      draft.commitBusy = false;
      const refreshed = await loadContacts({ preserveStatus: true });
      if (epoch !== state.sessionEpoch || state.selectedContactId !== draft.contactId || !refreshed || !state.settlementDraft) {
        if (epoch === state.sessionEpoch) setStatus('Movimiento guardado. Actualiza para consultar el saldo.');
        return;
      }
      settlementNotice(state.settlementDraft, 'Movimiento guardado. Saldo actualizado.');
    } catch (error) {
      if (epoch !== state.sessionEpoch || state.settlementDraft !== draft) return;
      draft.commitBusy = false;
      const code = error?.code;
      if (code === 'STALE_PREVIEW') {
        draft.pendingCommit = null;
        draft.preview = null;
        draft.previewKey = null;
        draft.overageConfirmed = false;
        await loadSelectedObligations();
        if (state.settlementDraft === draft) settlementNotice(draft, 'El saldo cambió. No se guardó el movimiento. Pulsa Guardar para revisar el nuevo importe.');
      } else if (code === 'IDEMPOTENCY_CONFLICT') {
        draft.pendingCommit = null;
        draft.preview = null;
        draft.previewKey = null;
        draft.overageConfirmed = false;
        await loadSelectedObligations();
        if (state.settlementDraft === draft) settlementNotice(draft, 'Este envío ya está asociado a otro movimiento. Revisa el historial antes de continuar.');
      } else if (error?.retryable) {
        pending.uncertain = true;
        setStatus('Reintenta el mismo movimiento para comprobar si quedó registrado.');
      } else {
        draft.pendingCommit = null;
        draft.preview = null;
        draft.previewKey = null;
        draft.overageConfirmed = false;
        settlementNotice(draft, errorMessage(error));
      }
    } finally {
      if (epoch === state.sessionEpoch && state.settlementDraft === draft) {
        draft.commitBusy = false;
        renderContactDetail();
      }
    }
  }

  function renderContactDetail() {
    const contact = selected();
    detail.replaceChildren();
    if (!contact) {
      detail.hidden = true;
      if (detail.open) detail.close();
      byId('fortuna-new-obligation-btn').disabled = false;
      return;
    }

    detail.hidden = false;
    if (!detail.open && typeof detail.showModal === 'function') detail.showModal();
    const heading = el('div', 'fortuna-detail-head');
    const identity = el('div');
    identity.append(el('h3', '', contact.display_name));
    identity.append(el('p', '', [contact.phone, contact.notes].filter(Boolean).join(' · ') || 'Sin teléfono ni notas'));
    const close = el('button', 'btn btn-secondary', 'Cerrar ficha');
    close.type = 'button';
    close.dataset.closeContactDetail = 'true';
    heading.append(identity, close);
    detail.append(heading);

    if (contact.linked_profile_id && contact.is_dependent === false) {
      if (contact.history_migrated === true) {
        detail.append(el('p', 'fortuna-history-migration-status', '✓ Historial de CuevaCoin migrado y conciliado'));
      } else {
        const migrationPanel = el('section', 'fortuna-history-migration');
        migrationPanel.append(el('p', 'fortuna-dialog-note',
          'Esta cuenta está clasificada como Solo FORTUNA. Puedes importar sus movimientos, solicitudes de retiro y evidencias históricas sin duplicar el saldo.'));
        const migrationButton = el('button', 'btn btn-secondary',
          state.migrationBusy ? 'Preparando migración…' : 'Importar historial de CuevaCoin');
        migrationButton.type = 'button';
        migrationButton.dataset.migrateHistory = 'true';
        migrationButton.disabled = state.migrationBusy;
        migrationPanel.append(migrationButton);
        detail.append(migrationPanel);
      }
    }

    const summaries = contactCurrencies(contact);
    if (summaries.length) {
      const totals = el('div', 'fortuna-detail-totals');
      for (const summary of summaries) {
        const item = el('div', 'fortuna-detail-total');
        const receivable = safeMinor(summary.te_debe_minor);
        const payable = safeMinor(summary.le_debes_minor);
        if (receivable > 0n && payable > 0n) item.append(el('small', '', 'Posición mixta en ' + summary.currency));
        item.append(el('strong', '', 'Te debe: ' + formatMinorAmount(String(receivable)) + ' ' + summary.currency));
        item.append(el('strong', '', 'Le debes: ' + formatMinorAmount(String(payable)) + ' ' + summary.currency));
        totals.append(item);
      }
      detail.append(totals);
    } else {
      detail.append(el('p', '', 'Este contacto no tiene obligaciones abiertas.'));
    }

    detail.append(renderSettlementWorkbench(contact));
    const add = el('button', 'btn btn-secondary', 'Anotar deuda sin entrega de dinero');
    add.type = 'button';
    add.dataset.addObligation = 'true';
    detail.append(add);

    if (state.loadingObligations) {
      detail.append(el('p', '', 'Consultando obligaciones abiertas…'));
    } else if (state.selectedObligations.length) {
      detail.append(el('h4', '', 'Obligaciones abiertas'));
      const rows = el('div', 'fortuna-obligation-list');
      for (const obligation of state.selectedObligations) {
        const row = el('article', 'fortuna-obligation-row');
        const copy = el('div');
        copy.append(el('strong', '', obligation.description));
        copy.append(el('p', '', (obligation.direction === 'receivable' ? 'Te deben' : 'Tú debes')
          + ' · ' + obligation.currency
          + (obligation.due_at ? ' · Vence ' + new Date(obligation.due_at).toLocaleDateString() : '')));
        row.append(copy, el('span', '', formatMinorAmount(obligation.remaining_minor) + ' ' + obligation.currency));
        rows.append(row);
      }
      detail.append(rows);
    } else {
      detail.append(el('p', '', 'No hay obligaciones pendientes para este contacto.'));
    }

    byId('fortuna-new-obligation-btn').disabled = false;
  }

  function renderHistory() {
    history.replaceChildren();
    const contact = selected();
    if (!contact) {
      const empty = el('div', 'fortuna-empty-state');
      empty.append(el('span', '', '📚'));
      empty.append(el('h3', '', 'Selecciona un contacto'));
      empty.append(el('p', '', 'Selecciona un contacto para consultar sus obligaciones pendientes.'));
      history.append(empty);
      return;
    }
    if (!state.selectedObligations.length) {
      const empty = el('div', 'fortuna-empty-state');
      empty.append(el('span', '', '📚'));
      empty.append(el('h3', '', 'Sin obligaciones abiertas'));
      empty.append(el('p', '', contact.display_name + ' no tiene obligaciones pendientes.'));
      history.append(empty);
      return;
    }
    for (const obligation of state.selectedObligations) {
      const row = el('article', 'fortuna-preview-history-row');
      const copy = el('div');
      copy.append(el('strong', '', obligation.description));
      copy.append(el('small', '', contact.display_name + ' · '
        + (obligation.direction === 'receivable' ? 'Te deben' : 'Tú debes') + ' · Abierta'));
      row.append(copy, el('span', '', formatMinorAmount(obligation.remaining_minor) + ' ' + obligation.currency));
      history.append(row);
    }
  }

  function renderActivity() {
    activity.replaceChildren();
    const contact = selected();
    if (!contact) {
      const empty = el('div', 'fortuna-empty-state');
      empty.append(el('span', '', '🧾'));
      empty.append(el('h3', '', 'Selecciona un contacto'));
      empty.append(el('p', '', 'Selecciona un contacto para ver sus movimientos.'));
      activity.append(empty);
      return;
    }
    if (state.loadingActivity && !state.activityItems.length) {
      activity.append(el('div', 'fortuna-empty-state', 'Consultando movimientos…'));
      return;
    }
    if (!state.activityItems.length) {
      const empty = el('div', 'fortuna-empty-state');
      empty.append(el('span', '', '🧾'));
      empty.append(el('h3', '', 'Sin movimientos registrados'));
      empty.append(el('p', '', contact.display_name + ' todavía no tiene eventos financieros en tu libro.'));
      activity.append(empty);
      return;
    }

    const labels = {
      obligation_opened: 'Obligación creada',
      cash_received: 'Dinero recibido',
      cash_paid: 'Dinero pagado',
      compensation: 'Compensación',
      reversal: 'Reversión',
      adjustment: 'Ajuste',
    };
    for (const item of state.activityItems) {
      const row = el('article', 'fortuna-activity-row');
      const heading = el('div', 'fortuna-activity-heading');
      const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      let eventLabel = labels[item.event_type] || 'Movimiento registrado';
      let amountLabel = formatMinorAmount(item.total_amount_minor);
      if (item.event_type === 'obligation_opened' && contact?.history_migrated === true) {
        eventLabel = 'Saldo inicial provisional (neutralizado)';
      }
      if (item.event_type === 'legacy_history') {
        const signedAmount = (value) => {
          const numeric = Number(value);
          if (!Number.isFinite(numeric)) return amountLabel;
          const minor = BigInt(Math.round(Math.abs(numeric) * 100));
          return (numeric > 0 ? '+' : numeric < 0 ? '−' : '') + formatMinorAmount(minor.toString());
        };
        if (metadata.source_kind === 'transaction') {
          const sourceLabels = {
            deposito_admin: 'Depósito registrado en CuevaCoin',
            retiro_admin: 'Ajuste registrado en CuevaCoin',
            retiro: 'Retiro registrado en CuevaCoin',
            transferencia: 'Transferencia registrada en CuevaCoin',
          };
          eventLabel = sourceLabels[metadata.original_type] || 'Movimiento de CuevaCoin';
          amountLabel = signedAmount(metadata.original_amount);
        } else if (metadata.source_kind === 'balance_reconciliation') {
          eventLabel = 'Conciliación de saldo histórico';
          amountLabel = signedAmount(metadata.delta_amount);
        } else if (metadata.source_kind === 'withdrawal_request') {
          eventLabel = 'Solicitud de retiro · ' + String(metadata.original_status || 'sin estado');
        } else if (metadata.source_kind === 'opening_snapshot_replaced') {
          eventLabel = 'Neutralización del saldo inicial provisional';
          amountLabel = signedAmount(metadata.delta_amount);
        }
      }
      heading.append(el('strong', '', eventLabel));
      if (amountLabel) heading.append(el('span', '', amountLabel + ' ' + item.currency));
      row.append(heading);
      const date = new Date(item.occurred_at);
      row.append(el('small', 'fortuna-activity-meta',
        (Number.isNaN(date.getTime()) ? 'Fecha no disponible' : date.toLocaleString())
        + ' · ' + item.currency));
      if (item.ledger_entries.length) {
        const entries = el('div', 'fortuna-activity-entries');
        for (const entry of item.ledger_entries) {
          const entryRow = el('div', 'fortuna-activity-entry');
          entryRow.append(el('span', '', entry.description));
          entryRow.append(el('strong', '', formatMinorAmount(entry.amount_minor) + ' ' + item.currency));
          entries.append(entryRow);
        }
        row.append(entries);
      }
      if (item.event_type === 'legacy_history') {
        const detailText = metadata.original_motive || metadata.explanation;
        if (detailText) row.append(el('p', 'fortuna-activity-meta', String(detailText)));
        if (metadata.source_kind === 'withdrawal_request') {
          row.append(el('small', 'fortuna-activity-meta',
            'Estado histórico: ' + String(metadata.original_status || 'desconocido')
            + ' · No modifica el saldo de FORTUNA'));
        }
        if (metadata.source_kind === 'transaction') {
          row.append(el('small', 'fortuna-activity-meta',
            'Saldo registrado en CuevaCoin: '
            + String(metadata.original_balance_before ?? '—') + ' → '
            + String(metadata.original_balance_after ?? '—') + ' CUP'));
        }
      }
      if (item.reversal_reason) row.append(el('p', 'fortuna-activity-meta', 'Motivo de reversión: ' + item.reversal_reason));
      if (item.audit_action) {
        row.append(el('small', 'fortuna-activity-audit', 'Auditoría: ' + item.audit_action.replace(/_/g, ' ')));
      }
      activity.append(row);
    }

    if (state.activityHasMore) {
      const more = el('button', 'btn btn-secondary fortuna-activity-more',
        state.loadingActivity ? 'Cargando…' : 'Cargar movimientos anteriores');
      more.type = 'button';
      more.dataset.loadMoreActivity = 'true';
      more.disabled = state.loadingActivity;
      activity.append(more);
    }
  }

  async function runHistoryMigration() {
    const contact = selected();
    if (!contact || state.migrationBusy) return;
    state.migrationBusy = true;
    renderContactDetail();
    setStatus('Verificando movimientos y conciliación histórica…');
    try {
      const preview = await previewFortunaProfileHistoryMigration(contact.contact_id);
      if (!preview.ready) {
        const reasons = [];
        if (preview.invalid_transaction_count > 0) reasons.push(preview.invalid_transaction_count + ' movimientos con importe/saldo inconsistente');
        if (preview.pending_withdrawal_count > 0) reasons.push(preview.pending_withdrawal_count + ' solicitudes de retiro pendientes');
        if (preview.final_snapshot_minor !== preview.source_balance_minor) reasons.push('el último saldo histórico no coincide con el saldo actual');
        if (preview.existing_event_count !== 1 || preview.existing_ledger_entry_count !== 1) reasons.push('el contacto ya tiene movimientos adicionales en FORTUNA');
        setStatus('Migración detenida sin cambios: ' + (reasons.join('; ') || 'la cuenta necesita revisión manual antes de importar.'));
        return;
      }
      const gaps = preview.reconciliation_gaps.map((gap) =>
        String(gap.delta) + ' CUP (' + String(gap.occurred_at || '').slice(0, 10) + ')'
      );
      const confirmation = [
        'Se importarán ' + preview.transaction_count + ' movimientos y '
          + preview.withdrawal_request_count + ' solicitudes de retiro.',
        preview.reconciliation_count + ' conciliaciones de saldo: '
          + (gaps.length ? gaps.join(', ') : 'ninguna') + '.',
        'Principal histórico reconstruido: ' + formatMinorAmount(preview.historical_principal_minor) + ' CUP.',
        'Saldo pendiente actual a conservar: ' + formatMinorAmount(preview.source_balance_minor) + ' CUP.',
        'Las solicitudes rechazadas se conservarán como historial y no cambiarán el saldo.',
        'No se borrará ningún dato original de CuevaCoin.',
        '',
        '¿Confirmas importar este historial a FORTUNA?'
      ].join('\n');
      if (!window.confirm(confirmation)) {
        setStatus('Migración cancelada. No se modificó ningún dato.');
        return;
      }
      setStatus('Importando historial de CuevaCoin…');
      const result = await migrateFortunaProfileHistory(contact.contact_id);
      await loadContacts({ preserveStatus: true });
      setStatus('Historial migrado: ' + result.transaction_count + ' movimientos, '
        + result.withdrawal_request_count + ' solicitudes y '
        + result.reconciliation_count + ' conciliaciones. Saldo FORTUNA: '
        + formatMinorAmount(result.source_balance_minor) + ' CUP.');
    } catch (error) {
      setStatus(errorMessage(error));
    } finally {
      state.migrationBusy = false;
      renderContactDetail();
    }
  }

  function renderSummary() {
    const totals = new Map();
    for (const contact of state.contacts) {
      for (const item of contactCurrencies(contact)) {
        const current = totals.get(item.currency) ?? { receivable: 0n, payable: 0n };
        current.receivable += safeMinor(item.te_debe_minor);
        current.payable += safeMinor(item.le_debes_minor);
        totals.set(item.currency, current);
      }
    }
    const summaryRows = (key) => {
      const currencies = new Set(['CUP', 'USD']);
      for (const [currency, amounts] of totals.entries()) if (amounts[key] > 0n) currencies.add(currency);
      return [...currencies].sort((a, b) => a === 'CUP' ? -1 : b === 'CUP' ? 1 : a.localeCompare(b))
        .map((currency) => [currency, totals.get(currency)?.[key] ?? 0n]);
    };
    const cards = root.querySelectorAll('.fortuna-summary-card');
    for (const [index, key] of [[0, 'receivable'], [1, 'payable']]) {
      const strong = cards[index]?.querySelector('strong');
      if (!strong) continue;
      strong.replaceChildren();
      if (state.loadingContacts) strong.textContent = '…';
      else {
        const rows = el('span', 'fortuna-summary-values');
        for (const [currency, amount] of summaryRows(key)) {
          const row = el('span', 'fortuna-summary-value');
          row.append(el('span', '', currency), el('span', '', ':'), el('b', '', formatTotal(amount)));
          rows.append(row);
        }
        strong.append(rows);
      }
      cards[index].querySelector('small').textContent = 'Totales por moneda';
    }
    if (cards[2]) {
      cards[2].querySelector('strong').textContent = state.loadingContacts ? '…' : String(state.contacts.length);
      cards[2].querySelector('small').textContent = 'Contactos guardados';
    }
    renderContacts();
    renderContactDetail();
    renderHistory();
    renderActivity();
  }

  function errorMessage(error) {
    if (error instanceof FortunaApiError) return error.message;
    return 'No se pudo completar la operación. Vuelve a intentarlo.';
  }

  async function loadContacts({ preserveStatus = false } = {}) {
    const epoch = state.sessionEpoch;
    state.loadingContacts = true;
    renderSummary();
    try {
      const records = await listContacts();
      if (epoch !== state.sessionEpoch) return false;
      state.contacts = records;
      if (state.selectedContactId && !state.contacts.some((item) => item.contact_id === state.selectedContactId)) {
        state.selectedContactId = null;
        state.selectedObligations = [];
        state.activityItems = [];
        state.activityHasMore = false;
        state.activityCursor = null;
        state.activityRequest += 1;
        state.loadingActivity = false;
      }
      state.loadingContacts = false;
      renderSummary();
      if (state.selectedContactId) await Promise.all([loadSelectedObligations(), loadSelectedActivity()]);
      if (!preserveStatus) setStatus(state.contacts.length
        ? 'Libro actualizado desde el servidor.'
        : 'Tu libro está vacío. Crea tu primer contacto.');
      return true;
    } catch (error) {
      if (epoch !== state.sessionEpoch) return false;
      state.contacts = [];
      state.selectedContactId = null;
      state.selectedObligations = [];
      state.activityItems = [];
      state.activityHasMore = false;
      state.activityCursor = null;
      state.activityRequest += 1;
      state.loadingActivity = false;
      state.loadingContacts = false;
      renderSummary();
      setStatus(errorMessage(error));
      return false;
    }
  }

  async function loadSelectedObligations() {
    const contact = selected();
    if (!contact) return false;
    const epoch = state.sessionEpoch;
    const request = ++state.obligationRequest;
    const contactId = contact.contact_id;
    if (state.settlementDraft?.contactId === contactId && !state.settlementDraft.pendingCommit) {
      invalidateSettlementPreview(state.settlementDraft);
    }
    state.loadingObligations = true;
    renderContactDetail();
    try {
      const records = await listObligations(contactId);
      if (epoch !== state.sessionEpoch || request !== state.obligationRequest || state.selectedContactId !== contactId) return false;
      state.selectedObligations = Array.isArray(records) ? records : [];
      state.loadingObligations = false;
      renderContactDetail();
      renderHistory();
      return true;
    } catch (error) {
      if (epoch !== state.sessionEpoch || request !== state.obligationRequest) return false;
      state.selectedObligations = [];
      state.loadingObligations = false;
      renderContactDetail();
      setStatus(errorMessage(error));
      return false;
    }
  }

  async function loadSelectedActivity({ append = false } = {}) {
    const contact = selected();
    if (!contact || (append && state.loadingActivity)) return false;
    if (!append) state.loadingActivity = false;
    const epoch = state.sessionEpoch;
    const request = ++state.activityRequest;
    const contactId = contact.contact_id;
    const cursor = append ? state.activityCursor : null;
    if (!append) {
      state.activityItems = [];
      state.activityHasMore = false;
      state.activityCursor = null;
    }
    state.loadingActivity = true;
    renderActivity();
    try {
      const page = await listActivity(contactId, { limit: 50, before: cursor });
      if (epoch !== state.sessionEpoch || request !== state.activityRequest
        || state.selectedContactId !== contactId) return false;
      state.activityItems = append ? [...state.activityItems, ...page.items] : page.items;
      state.activityHasMore = page.has_more;
      state.activityCursor = page.next_cursor;
      return true;
    } catch (error) {
      if (epoch !== state.sessionEpoch || request !== state.activityRequest
        || state.selectedContactId !== contactId) return false;
      setStatus(errorMessage(error));
      if (!append) {
        state.activityItems = [];
        state.activityHasMore = false;
        state.activityCursor = null;
      }
      return false;
    } finally {
      if (epoch === state.sessionEpoch && request === state.activityRequest
        && state.selectedContactId === contactId) {
        state.loadingActivity = false;
        renderActivity();
      }
    }
  }

  function lockFormFields(form, locked) {
    form.querySelectorAll('input, textarea, select').forEach((field) => {
      field.readOnly = locked && (field.tagName === 'INPUT' || field.tagName === 'TEXTAREA');
      field.disabled = locked && field.tagName === 'SELECT';
    });
  }

  function openNewContact() {
    if (state.pendingContact?.uncertain) {
      byId('fortuna-contact-name').value = state.pendingContact.payload.displayName;
      byId('fortuna-contact-phone').value = state.pendingContact.payload.phone;
      byId('fortuna-contact-notes').value = state.pendingContact.payload.notes;
      lockFormFields(contactForm, true);
      byId('fortuna-contact-form-error').textContent = 'Reintenta exactamente este envío para conservar su clave idempotente.';
    } else {
      state.pendingContact = null;
      contactForm.reset();
      lockFormFields(contactForm, false);
      byId('fortuna-contact-form-error').textContent = '';
    }
    openDialog(contactDialog, 'fortuna-contact-name');
  }

  function openNewObligation({ defaults = null } = {}) {
    const contact = selected();
    if (!contact) {
      activateTab('contacts');
      setStatus('Selecciona un contacto para registrar la obligación.');
      search.focus();
      return;
    }
    if (state.pendingObligation?.uncertain && state.pendingObligation.payload.contactId !== contact.contact_id) {
      setStatus('Hay un envío sin resultado confirmado. Vuelve a la ficha original y reintenta allí antes de iniciar otra obligación.');
      return;
    }
    if (state.pendingObligation?.uncertain && state.pendingObligation.payload.contactId === contact.contact_id) {
      const pending = state.pendingObligation.payload;
      byId('fortuna-obligation-direction').value = pending.direction;
      byId('fortuna-obligation-currency').value = pending.currency;
      byId('fortuna-obligation-amount').value = formatMinorAmount(pending.amountMinor);
      byId('fortuna-obligation-description').value = pending.description;
      lockFormFields(obligationForm, true);
      byId('fortuna-obligation-form-error').textContent = 'Reintenta exactamente este envío para conservar su clave idempotente.';
    } else {
      state.pendingObligation = null;
      obligationForm.reset();
      lockFormFields(obligationForm, false);
      byId('fortuna-obligation-form-error').textContent = '';
      if (defaults) {
        byId('fortuna-obligation-direction').value = defaults.direction || 'payable';
        byId('fortuna-obligation-currency').value = defaults.currency || 'CUP';
        byId('fortuna-obligation-amount').value = defaults.amount || '';
        byId('fortuna-obligation-description').value = defaults.description || '';
      }
    }
    byId('fortuna-obligation-contact').textContent = 'Contacto: ' + contact.display_name;
    openDialog(obligationDialog, 'fortuna-obligation-amount');
  }

  byId('fortuna-new-contact-btn').addEventListener('click', openNewContact);
  byId('fortuna-link-profile-btn').addEventListener('click', () => {
    byId('fortuna-profile-query').value = '';
    profileResults.replaceChildren();
    byId('fortuna-profile-search-error').textContent = '';
    openDialog(linkProfileDialog, 'fortuna-profile-query');
  });
  byId('fortuna-new-obligation-btn').addEventListener('click', openNewObligation);
  byId('fortuna-refresh-btn')?.addEventListener('click', () => { void loadContacts(); });

  root.querySelectorAll('[data-close-dialog]').forEach((button) => {
    button.addEventListener('click', (event) => {
      if (button.dataset.closeDialog === 'fortuna-obligation-dialog') state.newContactNeedsObligation = false;
      closeDialog(byId(button.dataset.closeDialog));
    });
  });
  root.querySelectorAll('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        if (dialog === obligationDialog) state.newContactNeedsObligation = false;
        closeDialog(dialog);
      }
    });
  });

  contactForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = byId('fortuna-contact-form-error');
    const submit = contactForm.querySelector('button[type="submit"]');
    error.textContent = '';
    try {
      const normalized = normalizeContactDraft({
        name: byId('fortuna-contact-name').value,
        phone: byId('fortuna-contact-phone').value,
        notes: byId('fortuna-contact-notes').value,
      });
      const fingerprint = JSON.stringify(normalized);
      if (!state.pendingContact || state.pendingContact.fingerprint !== fingerprint) {
        state.pendingContact = {
          fingerprint,
          idempotencyKey: createIdempotencyKey(),
          payload: normalized,
        };
      }
      submit.disabled = true;
      contactDialog.querySelectorAll('[data-close-dialog]').forEach((button) => { button.disabled = true; });
      lockFormFields(contactForm, false);
      contactForm.querySelectorAll('input, textarea').forEach((field) => { field.disabled = true; });
      submit.textContent = 'Guardando…';
      const response = await createContact({
        ...state.pendingContact.payload,
        idempotencyKey: state.pendingContact.idempotencyKey,
      });
      state.pendingContact = null;
      closeDialog(contactDialog);
      if (response?.contact_id) {
        state.selectedContactId = response.contact_id;
        state.selectedObligations = [];
      }
      const loaded = await loadContacts({ preserveStatus: true });
      if (response?.contact_id) activateTab('contacts');
      setStatus(loaded ? 'Contacto guardado. Ahora registra la deuda inicial.' : 'Contacto guardado. No se pudo actualizar la lista; usa Actualizar.');
      if (response?.contact_id) {
        state.newContactNeedsObligation = false;
        openNewObligation();
      }
    } catch (validationOrApiError) {
      error.textContent = errorMessage(validationOrApiError);
      if (validationOrApiError?.retryable && state.pendingContact) {
        state.pendingContact.uncertain = true;
        byId('fortuna-contact-name').value = state.pendingContact.payload.displayName;
        byId('fortuna-contact-phone').value = state.pendingContact.payload.phone;
        byId('fortuna-contact-notes').value = state.pendingContact.payload.notes;
        lockFormFields(contactForm, true);
        error.textContent += ' Reintenta sin cambiar los datos.';
      } else {
        state.pendingContact = null;
        lockFormFields(contactForm, false);
      }
    } finally {
      submit.disabled = false;
      contactDialog.querySelectorAll('[data-close-dialog]').forEach((button) => { button.disabled = false; });
      contactForm.querySelectorAll('input, textarea').forEach((field) => { field.disabled = false; });
      submit.textContent = state.pendingContact?.uncertain ? 'Reintentar mismo envío' : 'Guardar contacto';
    }
  });

  obligationDialog.addEventListener('close', () => {
    state.newContactNeedsObligation = false;
  });

  linkProfileForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = byId('fortuna-profile-query').value.trim();
    const error = byId('fortuna-profile-search-error');
    error.textContent = '';
    profileResults.replaceChildren();
    try {
      const matches = await searchFortunaProfiles(query);
      if (!matches.length) {
        profileResults.append(el('p', 'fortuna-empty-state', 'No hay usuarios activos coincidentes.'));
        return;
      }
      for (const profile of matches) {
        const row = el('article', 'fortuna-contact-card');
        const identity = el('div');
        identity.append(el('strong', '', profile.display_name));
        identity.append(el('small', '', '@' + profile.username));
        const roleLabel = el('small', 'fortuna-server-note', 'Clasificación actual: ' + (profile.is_dependent ? 'Dependiente' : 'No dependiente'));
        roleLabel.dataset.profileRoleLabel = 'true';
        identity.append(roleLabel);
        identity.append(el('small', 'fortuna-server-note', 'Contacto FORTUNA: ' + (profile.is_fortuna_contact ? 'Vinculado' : 'No vinculado')));
        const actions = el('div', 'fortuna-dialog-actions');
        const role = el('button', 'btn btn-secondary', profile.is_dependent ? 'Quitar de dependientes' : 'Marcar dependiente');
        role.type = 'button';
        role.dataset.setProfileDependentRole = profile.profile_id;
        role.dataset.nextDependent = String(!profile.is_dependent);
        const privateOnly = el('button', 'btn btn-secondary', 'Solo FORTUNA');
        privateOnly.type = 'button';
        privateOnly.dataset.linkProfileId = profile.profile_id;
        privateOnly.dataset.linkProfileDependent = 'false';
        const both = el('button', 'btn btn-primary', 'FORTUNA + dependiente');
        both.type = 'button';
        both.dataset.linkProfileId = profile.profile_id;
        both.dataset.linkProfileDependent = 'true';
        actions.append(role, privateOnly, both);
        row.append(identity, actions);
        profileResults.append(row);
      }
    } catch (searchError) {
      error.textContent = errorMessage(searchError);
    }
  });

  profileResults.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-set-profile-dependent-role], [data-link-profile-id]');
    if (!button) return;
    const profileRow = button.closest('.fortuna-contact-card');
    profileRow?.querySelectorAll('button').forEach((item) => { item.disabled = true; });
    try {
      if (button.dataset.setProfileDependentRole) {
        const isDependent = button.dataset.nextDependent === 'true';
        await setFortunaProfileDependentRole(button.dataset.setProfileDependentRole, isDependent);
        const roleLabel = profileRow?.querySelector('[data-profile-role-label]');
        if (roleLabel) roleLabel.textContent = 'Clasificación actual: ' + (isDependent ? 'Dependiente' : 'No dependiente');
        button.textContent = isDependent ? 'Quitar de dependientes' : 'Marcar dependiente';
        button.dataset.nextDependent = String(!isDependent);
        setStatus(isDependent
          ? 'Cuenta clasificada como dependiente de CuevaCoin. No se creó contacto ni se modificó su saldo.'
          : 'Cuenta excluida de dependientes y nómina. Su cuenta e historial se conservaron.');
        return;
      }

      const isDependent = button.dataset.linkProfileDependent === 'true';
      const linked = await linkFortunaProfileContact(button.dataset.linkProfileId, isDependent);
      state.selectedContactId = linked.contact_id;
      state.selectedObligations = [];
      closeDialog(linkProfileDialog);
      await loadContacts({ preserveStatus: true });
      activateTab('contacts');
      const balanceMinor = BigInt(String(linked.balance_minor ?? '0'));
      const hasNewBalanceToConfirm = linked.is_new_contact && balanceMinor > 0n;
      const roleMessage = linked.is_dependent
        ? 'Usuario clasificado como dependiente y contacto de FORTUNA. '
        : 'Usuario clasificado solo para FORTUNA; no aparecerá en dependientes ni nómina. ';
      setStatus(roleMessage + (hasNewBalanceToConfirm
        ? 'Revisa y confirma el saldo de CuevaCoin como deuda inicial en CUP.'
        : linked.is_new_contact
          ? 'Contacto creado. Puedes registrar una obligación cuando corresponda.'
          : 'Clasificación actualizada. Se conservó la ficha y no se duplicó ninguna deuda.'));
      if (hasNewBalanceToConfirm) {
        openNewObligation({ defaults: {
          direction: 'payable',
          currency: 'CUP',
          amount: (balanceMinor / 100n).toString() + ',' + (balanceMinor % 100n).toString().padStart(2, '0'),
          description: 'Saldo CuevaCoin pendiente de liquidar',
        } });
      }
    } catch (linkError) {
      byId('fortuna-profile-search-error').textContent = errorMessage(linkError);
    } finally {
      if (linkProfileDialog.open) {
        profileRow?.querySelectorAll('button').forEach((item) => { item.disabled = false; });
      }
    }
  });

  obligationForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = byId('fortuna-obligation-form-error');
    const submit = obligationForm.querySelector('button[type="submit"]');
    error.textContent = '';
    const contact = selected();
    if (!contact) {
      error.textContent = 'La ficha de contacto ya no está disponible. Cierra el formulario y vuelve a seleccionarla.';
      return;
    }
    try {
      const validated = validateObligationDraft({
        direction: byId('fortuna-obligation-direction').value,
        currency: byId('fortuna-obligation-currency').value,
        amount: byId('fortuna-obligation-amount').value,
        description: byId('fortuna-obligation-description').value,
      });
      const payload = {
        contactId: contact.contact_id,
        direction: validated.direction,
        currency: validated.currency,
        amountMinor: validated.amountMinor,
        description: validated.description,
        dueAt: null,
      };
      const fingerprint = JSON.stringify(payload);
      if (!state.pendingObligation || state.pendingObligation.fingerprint !== fingerprint) {
        state.pendingObligation = {
          fingerprint,
          idempotencyKey: createIdempotencyKey(),
          payload,
        };
      }
      submit.disabled = true;
      obligationDialog.querySelectorAll('[data-close-dialog]').forEach((button) => { button.disabled = true; });
      obligationForm.querySelectorAll('input, textarea, select').forEach((field) => { field.disabled = true; });
      submit.textContent = 'Guardando…';
      await openObligation({
        ...state.pendingObligation.payload,
        idempotencyKey: state.pendingObligation.idempotencyKey,
      });
      state.pendingObligation = null;
      state.newContactNeedsObligation = false;
      closeDialog(obligationDialog);
      await loadContacts({ preserveStatus: true });
      setStatus('Contacto y deuda inicial guardados correctamente.');
    } catch (validationOrApiError) {
      error.textContent = errorMessage(validationOrApiError);
      if (validationOrApiError?.retryable && state.pendingObligation) {
        state.pendingObligation.uncertain = true;
        lockFormFields(obligationForm, true);
        const pending = state.pendingObligation.payload;
        byId('fortuna-obligation-direction').value = pending.direction;
        byId('fortuna-obligation-currency').value = pending.currency;
        byId('fortuna-obligation-amount').value = formatMinorAmount(pending.amountMinor);
        byId('fortuna-obligation-description').value = pending.description;
        error.textContent += ' Reintenta sin cambiar los datos.';
      } else {
        state.pendingObligation = null;
        lockFormFields(obligationForm, false);
      }
    } finally {
      submit.disabled = false;
      obligationDialog.querySelectorAll('[data-close-dialog]').forEach((button) => { button.disabled = false; });
      obligationForm.querySelectorAll('input, textarea, select').forEach((field) => {
        field.disabled = field.tagName === 'SELECT' && Boolean(state.pendingObligation?.uncertain);
      });
      submit.textContent = state.pendingObligation?.uncertain ? 'Reintentar mismo envío' : 'Guardar obligación';
    }
  });

  list.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-open-contact]');
    if (!button) return;
    if (state.settlementDraft?.pendingCommit && state.settlementDraft.contactId !== button.dataset.openContact) {
      setStatus('Hay una liquidación sin resultado confirmado para otro contacto. Reintenta esa misma confirmación antes de cambiar de ficha.');
      return;
    }
    state.selectedContactId = button.dataset.openContact;
    state.selectedObligations = [];
    state.activityRequest += 1;
    state.loadingActivity = false;
    state.activityItems = [];
    state.activityHasMore = false;
    state.activityCursor = null;
    renderContactDetail();
    renderHistory();
    renderActivity();
    setStatus('Consultando ficha, obligaciones y movimientos del contacto…');
    await Promise.all([loadSelectedObligations(), loadSelectedActivity()]);
  });

  detail.addEventListener('click', (event) => {
    if (event.target !== detail) return;
    if (state.settlementDraft?.pendingCommit) {
      event.stopPropagation();
      setStatus('Hay una liquidación sin resultado definitivo. Reintenta la misma confirmación antes de cerrar la ficha.');
      return;
    }
    state.selectedContactId = null;
    state.selectedObligations = [];
    state.activityItems = [];
    state.activityHasMore = false;
    state.activityCursor = null;
    state.activityRequest += 1;
    state.loadingActivity = false;
    state.settlementDraft = null;
    state.obligationRequest += 1;
    detail.close();
    renderContactDetail();
    renderHistory();
    renderActivity();
  });

  detail.addEventListener('cancel', (event) => {
    if (state.settlementDraft?.pendingCommit) {
      event.preventDefault();
      setStatus('Hay una liquidación sin resultado definitivo. Reintenta la misma confirmación antes de cerrar la ficha.');
      return;
    }
    event.preventDefault();
    state.selectedContactId = null;
    state.selectedObligations = [];
    state.activityItems = [];
    state.activityHasMore = false;
    state.activityCursor = null;
    state.activityRequest += 1;
    state.loadingActivity = false;
    state.settlementDraft = null;
    state.obligationRequest += 1;
    detail.close();
    renderContactDetail();
    renderHistory();
    renderActivity();
  });

  detail.addEventListener('click', (event) => {
    if (event.target.closest('[data-close-contact-detail]')) {
      if (state.settlementDraft?.pendingCommit) {
        setStatus('Hay una confirmación de liquidación sin resultado definitivo. Reintenta la misma operación antes de cerrar esta ficha.');
        return;
      }
      state.selectedContactId = null;
      state.selectedObligations = [];
      state.activityItems = [];
      state.activityHasMore = false;
      state.activityCursor = null;
      state.activityRequest += 1;
      state.loadingActivity = false;
      state.settlementDraft = null;
      state.obligationRequest += 1;
      renderContactDetail();
      renderHistory();
      renderActivity();
    }
    if (event.target.closest('[data-add-obligation]')) openNewObligation();
    if (event.target.closest('[data-settlement-save]')) {
      if (state.settlementDraft?.pendingCommit?.uncertain) void confirmSettlementDraft();
      else void previewSettlementDraft();
    }
  });

  detail.addEventListener('click', (event) => {
    const button = event.target.closest('[data-migrate-history]');
    if (button) {
      event.preventDefault();
      void runHistoryMigration();
    }
  });

  activity.addEventListener('click', (event) => {
    const button = event.target.closest('[data-load-more-activity]');
    if (button && state.activityHasMore && !state.loadingActivity) {
      void loadSelectedActivity({ append: true });
    }
  });

  detail.addEventListener('input', (event) => {
    const target = event.target;
    const draft = state.settlementDraft;
    if (!draft || draft.pendingCommit) return;
    if (target.dataset.settlementField === 'amount') {
      draft.amount = target.value;
      invalidateSettlementPreview(draft);
    } else if (target.dataset.settlementAllocation) {
      draft.manualAllocations[target.dataset.settlementAllocation] = target.value;
      invalidateSettlementPreview(draft);
    }
  });

  detail.addEventListener('change', (event) => {
    const target = event.target;
    const draft = state.settlementDraft;
    if (!draft) return;

    if (target.dataset.settlementField && !draft.pendingCommit) {
      const field = target.dataset.settlementField;
      if (['flow', 'currency', 'mode'].includes(field)) {
        draft[field] = target.value;
        invalidateSettlementPreview(draft);
        const manualList = detail.querySelector('[data-settlement-manual-list]');
        if (manualList) {
          manualList.hidden = draft.mode !== 'manual';
          if (draft.mode === 'manual') renderManualSettlementAllocations(manualList, draft, false);
        }
      }
    }
  });

  search.addEventListener('input', renderContacts);
  currencyFilter.addEventListener('change', renderContacts);

  const tabs = Array.from(root.querySelectorAll('[data-fortuna-tab]'));
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activateTab(tab.dataset.fortunaTab));
    tab.addEventListener('keydown', (event) => {
      let next = null;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = tabs.length - 1;
      if (next === null) return;
      event.preventDefault();
      tabs[next].focus();
      activateTab(tabs[next].dataset.fortunaTab);
    });
  });

  window.loadFortunaData = () => loadContacts();
  window.resetFortunaPreviewDrafts = () => {
    byId('fortuna-payment-confirm')?.close();
    state.sessionEpoch += 1;
    state.obligationRequest += 1;
    state.contacts = [];
    state.selectedContactId = null;
    state.selectedObligations = [];
    state.activityItems = [];
    state.activityHasMore = false;
    state.activityCursor = null;
    state.loadingActivity = false;
    state.activityRequest += 1;
    state.loadingContacts = false;
    state.loadingObligations = false;
    state.pendingContact = null;
    state.pendingObligation = null;
    state.newContactNeedsObligation = false;
    state.settlementDraft = null;
    state.settlementPreviewRequest += 1;
    contactForm.reset();
    obligationForm.reset();
    search.value = '';
    currencyFilter.value = '';
    byId('fortuna-contact-form-error').textContent = '';
    byId('fortuna-obligation-form-error').textContent = '';
    closeDialog(contactDialog);
    closeDialog(obligationDialog);
    closeDialog(linkProfileDialog);
    activateTab('contacts');
    renderSummary();
    renderActivity();
    setStatus('Datos de la sesión anterior eliminados. Actualiza al entrar en tu libro.');
  };

  activateTab('contacts');
  renderSummary();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', inicializarFortuna, { once: true });
} else {
  inicializarFortuna();
}
