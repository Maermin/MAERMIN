// ============================================================================
// MAERMIN — Import handling  (window.MaerminImportView)
// ----------------------------------------------------------------------------
// Everything that brings bookings in by hand: the page "Data Management"
// (broker wizard, exchange / bank / aggregator / Steam, manual import, backup
// buttons, recent imports with undo) and the quick import dialog. Moved out of
// renderer.js as it was (C-02); the app keeps the bookings and hands them in.
//
//   DataManagementView, Dialog          components
//   importPasted(text, ctx)             what the quick dialog does with its text
//   stampImport(txs, source, existing)  rows with ids and one importId, run logged
//   undoImport(run, ctx)                that run's rows go to the Trash
// Tested in test/import-view.test.js and the app tests.
// ============================================================================
(function () {
  'use strict';
  const React = window.React;
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return window.MaerminI18n.t(k, f, v); }

  // Audit 2026-10-24 feature 3: every import run stamps its rows with one
  // importId and is logged (import-runs.js), so Import / Export can undo the
  // whole run: its rows that are still here go to the Trash as one entry.
  const stampImport = (txs, source, transactions) => {
    const IR = window.MaerminImportRuns;
    if (!Array.isArray(txs) || !txs.length) return txs;
    // Rows without an id (or with one already in use) could not be opened or deleted.
    if (window.MaerminSync && window.MaerminSync.withIds) txs = window.MaerminSync.withIds(txs, transactions);
    if (!IR) return txs;
    const s = IR.stamp(txs, source);
    IR.save(IR.add(IR.load(), s.run));
    return s.transactions;
  };
  const importSourceLabel = (src) => ({
    paste: __('irSrcPaste', 'Pasted import'), manual: __('irSrcManual', 'Manual import'), broker: __('irSrcBroker', 'Broker import'),
    exchange: __('irSrcExchange', 'Exchange sync'), bank: __('irSrcBank', 'Bank sync'), aggregator: __('irSrcAggregator', 'Aggregator'),
    steam: __('irSrcSteam', 'Steam inventory')
  }[src] || src);
  const undoImport = (run, { transactions, setTransactions, addToast }) => {
    const IR = window.MaerminImportRuns;
    const rows = IR ? IR.rowsOf(transactions, run.id) : [];
    if (!rows.length) return;
    setTransactions(prev => prev.filter(x => x.importId !== run.id));
    if (window.MaerminAuditLog) window.MaerminAuditLog.record('data.import.undo', `${rows.length} row(s) of an import moved to the Trash`);
    const msg = __('irUndone', '{n} imported {n:row|rows} moved to the Trash', { n: rows.length });
    const TR = window.MaerminTrash;
    if (!TR) { addToast(msg, 'success'); return; }
    const label = __('irTrashLabel', '{source} of {date} · {n} {n:row|rows}', { source: importSourceLabel(run.source), date: window.MaerminI18n.date(run.at, 'dateTime'), n: rows.length });
    TR.toastUndo(msg, TR.put('transaction', label, rows));
  };

  // The quick dialog: pasted JSON or CSV. onDone clears the text and closes,
  // onClose only closes; without either the dialog stays open with the text.
  const importPasted = (importData, { transactions, setTransactions, setPriceHistory, setRestoreDlg, addToast, t, currency, writePortfolioId, onDone, onClose }) => {
    if (!importData.trim()) {
      addToast(t.noDataToImport || 'No data to import', 'error');
      return;
    }
    
    try {
      // Try JSON first
      let imported;
      try {
        imported = JSON.parse(importData);
      } catch {
        // CSV: the wizard's parsing and row checks (MaerminImportMapping), with
        // the dialog's per-row category column. It used to be split into
        // { headers, rows }, which no branch below understood ("Unknown format").
        const IM = window.MaerminImportMapping;
        if (!IM || !IM.quickCSV) throw new Error('Invalid format');
        const res = IM.quickCSV(importData, { currency });
        const firstErr = res.errors[0] ? __('importRowError', 'Row {row}: {reason}', res.errors[0]) : '';
        if (!res.transactions.length) {
          // Keep the dialog and the pasted text so the user can correct it.
          addToast(`${t.noTransactionsFound || 'No transactions found'}${firstErr ? ' - ' + firstErr : ''}`, 'error');
          return;
        }
        const stamp = Date.now();
        // Into the portfolio the user is working in, like "+ Add Transaction".
        const added = stampImport(res.transactions.map((tx, idx) => ({ ...tx, id: (stamp + idx).toString(), notes: tx.notes || '', portfolioId: writePortfolioId })), 'paste', transactions);
        setTransactions(prev => [...prev, ...added]);
        const skipped = res.errors.length ? ' - ' + __('importRowsSkipped', '{n} {n:row|rows} skipped ({first})', { n: res.errors.length, first: firstErr }) : '';
        addToast(`${added.length} ${t.transactionsImported || 'transactions imported'}${skipped}`, res.errors.length ? 'warning' : 'success', res.errors.length ? 8000 : undefined);
        (res.warnings || []).slice(0, 2).forEach(w => addToast(w, 'warning', 10000));
        onDone();
        return;
      }
      
      if (window.MaerminRestoreDialog && window.MaerminRestoreDialog.kind(imported)) {
        // It replaces the current data: the dialog says what is in it and asks.
        onClose();
        setRestoreDlg({ obj: imported });
        return;
      } else if (Array.isArray(imported)) {
        // Array of transactions
        const newTransactions = imported.map((item, idx) => ({
          id: (Date.now() + idx).toString(),
          type: item.type || 'buy',
          category: item.category || 'crypto',
          symbol: item.symbol || item.asset || '',
          quantity: parseFloat(item.quantity || item.amount) || 0,
          price: parseFloat(item.price) || 0,
          fees: parseFloat(item.fees) || 0,
          date: item.date || window.MaerminUtils.todayISO(),
          notes: item.notes || '',
          currency: item.currency || currency,
          portfolioId: item.portfolioId || writePortfolioId
        }));
        const stampedNew = stampImport(newTransactions, 'paste', transactions);
        setTransactions(prev => [...prev, ...stampedNew]);
        addToast(`${newTransactions.length} ${t.transactionsImported || 'transactions imported'}`, 'success');
      } else if (imported.transactions) {
        // Backup format with transactions array
        const stampedRows = stampImport(imported.transactions, 'paste', transactions);
        setTransactions(prev => [...prev, ...stampedRows]);
        addToast(t.importSuccess || 'Import successful', 'success');
      } else if (imported.portfolio) {
        // OLD BACKUP FORMAT - Convert portfolio items to transactions
        const newTransactions = [];
        let count = 0;
        
        ['crypto', 'stocks', 'skins', 'commodities'].forEach(category => {
          const items = imported.portfolio[category] || [];
          items.forEach((item, idx) => {
            newTransactions.push({
              id: (Date.now() + count + idx).toString(),
              type: 'buy',
              category: category,
              symbol: item.symbol || item.name || '',
              quantity: parseFloat(item.amount) || 1,
              price: parseFloat(item.purchasePrice) || 0,
              fees: parseFloat(item.fees) || 0,
              date: item.purchaseDate || window.MaerminUtils.todayISO(),
              notes: item.notes || '',
              currency: currency,
              // Preserve CS2 skin metadata
              metadata: item.metadata || null,
              floatValue: item.floatValue || null,
              rarity: item.rarity || null,
              wear: item.wear || null
            });
            count++;
          });
        });
        
        if (newTransactions.length > 0) {
          const stampedOld = stampImport(newTransactions, 'paste', transactions);
          setTransactions(prev => [...prev, ...stampedOld]);
          
          // Restore priceHistory if present
          if (imported.priceHistory) {
            setPriceHistory(prev => ({ ...prev, ...imported.priceHistory }));
          }
          
          addToast(`${newTransactions.length} ${t.positionsImported || 'positions imported from backup'}`, 'success');
        } else {
          addToast(t.noDataToImport || 'No data to import', 'warning');
        }
      } else {
        // Keep the dialog and the text: nothing was imported.
        addToast(t.unknownFormat || 'Unknown format', 'error');
        return;
      }

      onDone();
    } catch (e) {
      console.error('Import error:', e);
      addToast(t.importError || 'Import failed - invalid format', 'error');
    }
  };

  // ========== DATA MANAGEMENT VIEW (Import / Export / Backup) ═══════════════
  const DataManagementView = ({ transactions, setTransactions, createBackup, exportData, downloadVaultBackup, vaultOn,
    theme, t, addToast, apiKeys, exchangeRate, currency, language, privacyMode, writePortfolioId, setRestoreDlg, initialSection }) => {
    const [importText, setImportText] = React.useState('');
    const [importing, setImporting]   = React.useState(false);
    // Phase 6 B-6: opens on Broker import (the common task first)
    const [section, setSection]       = React.useState(initialSection || 'broker'); // 'broker' | 'import' | 'export' | 'steam'
    // The view keeps its state: a deep link still switches the tab.
    React.useEffect(() => { if (initialSection) setSection(initialSection); }, [initialSection]);

    // source: text from a picked file; without it the pasted text is used.
    const handleImport = async (source) => {
      const raw = typeof source === 'string' ? source : importText;
      if (!raw.trim()) { addToast(__('pasteFirst', 'Paste JSON or CSV data first'), 'error'); return; }
      setImporting(true);
      try {
        let imported = [];
        const txt = raw.trim();
        if (txt.startsWith('[') || txt.startsWith('{')) {
          const parsed = JSON.parse(txt);
          // A full backup restores ALL data (watchlist, alerts, dividends,
          // journal, savings plans, net-worth, goals, settings, …) via the
          // engine and reloads — not just the transactions list.
          if (window.MaerminRestoreDialog && window.MaerminRestoreDialog.kind(parsed)) {
            setRestoreDlg({ obj: parsed });
            return;
          }
          imported = Array.isArray(parsed) ? parsed : (parsed.transactions || []);
        } else {
          // CSV: the same parsing and row checks as the quick Import dialog
          // (parseCSV returned { headers, rows }, so every CSV ended in
          // "No transactions found").
          const IM = window.MaerminImportMapping;
          if (!IM || !IM.quickCSV) throw new Error('CSV import not available');
          const res = IM.quickCSV(txt, { currency });
          const firstErr = res.errors[0] ? __('importRowError', 'Row {row}: {reason}', res.errors[0]) : '';
          if (!res.transactions.length) throw new Error((t.noTransactionsFound || 'No transactions found') + (firstErr ? ' - ' + firstErr : ''));
          imported = res.transactions.map(tx => ({ ...tx, notes: tx.notes || '', portfolioId: writePortfolioId }));
          if (res.errors.length) addToast(__('importRowsSkipped', '{n} {n:row|rows} skipped ({first})', { n: res.errors.length, first: firstErr }), 'warning', 8000);
          (res.warnings || []).slice(0, 2).forEach(w => addToast(w, 'warning', 10000));
        }
        if (!imported.length) throw new Error(t.noTransactionsFound || 'No transactions found');
        const newTxs = stampImport(imported.map((tx, i) => ({ id: (Date.now()+i).toString(), ...tx })), 'manual', transactions);
        setTransactions(prev => [...prev, ...newTxs]);
        setImportText('');
        addToast(__('txImportedN', '{n} {n:transaction|transactions} imported', { n: newTxs.length }), 'success');
      } catch(e) {
        addToast(__('importFailedMsg', 'Import failed: {msg}', { msg: e.message }), 'error');
      } finally { setImporting(false); }
    };

    // Open a file picker and hand the text of the chosen file to `done`.
    const pickTextFile = (accept, done) => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = accept;
      input.onchange = () => {
        const f = input.files && input.files[0];
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => done(String(reader.result || ''));
        reader.readAsText(f);
      };
      input.click();
    };

    // R3.4: the view frame; the title is in the page header
    const UIC = window.MaerminComponents;
    return React.createElement('div', { className: 'ui-view' },
      React.createElement('p', { className: 'ui-view__lead' },
        __('dmIntro', 'Export, import, backup your data or use the Broker Import Wizard to import from supported brokers.')
      ),

      // Sections (R2.2, B-3): a segmented control, a select on phones
      React.createElement(window.MaerminComponents.SectionSwitch, {
        label: t.dataManagement || 'Data Management', value: section, onChange: setSection, className: 'ui-section-switch--flush', 'data-testid': 'dm-sections',
        options: [
          { value: 'broker', label: t.brokerImport || 'Broker Import' },
          { value: 'import', label: __('dmManualImport', 'Manual Import') },
          { value: 'export', label: __('dmExportBackup', 'Export & Backup') }
        ].concat(window.MaerminSteamImport ? [{ value: 'steam', label: __('stTab', 'Steam inventory') }] : [])
      }),

      // Steam inventory import (P2-7): CS2 items as purchases, editable preview.
      section === 'steam' && window.MaerminSteamImport && React.createElement(window.MaerminSteamImport.Panel, {
        theme, workerUrl: apiKeys.cs2Worker, transactions, exchangeRate, addToast,
        portfolioId: writePortfolioId,
        onImport: (txs) => {
          const rows = stampImport(txs, 'steam', transactions);
          setTransactions(prev => [...prev, ...rows]);
          if (window.MaerminAuditLog) window.MaerminAuditLog.record('data.import', `${txs.length} Steam item transaction(s) imported`);
        }
      }),

      // ── Export & Backup ──────────────────────────────────────────────────
      section === 'export' && React.createElement(UIC.Card, { title: __('dmExportBackup', 'Export & Backup'), subtitle: __('dmTxInDb', '{n} {n:transaction|transactions} in database.', { n: transactions.length }) },
        React.createElement('div', { className: 'ui-actions' },
          // The encrypted copy is the one to keep; the same one as in Settings.
          vaultOn && React.createElement(UIC.Button, { variant: 'primary', icon: 'download', 'data-testid': 'dm-vault-backup', onClick: downloadVaultBackup }, t.backupVault || 'Backup vault (encrypted)'),
          React.createElement(UIC.Button, { variant: vaultOn ? 'secondary' : 'primary', icon: 'download', onClick: createBackup }, __('dmJsonBackup', 'JSON Backup'), ' ', React.createElement('span', { className: 'ui-btn__hint' }, __('dmFullRestore', '— full restore'))),
          React.createElement(UIC.Button, { icon: 'download', onClick: exportData }, __('dmExportCsv', 'Export CSV'), ' ', React.createElement('span', { className: 'ui-btn__hint' }, __('dmSpreadsheet', '— spreadsheet'))),
          // The chosen file opens in the restore dialog (handleImport).
          React.createElement(UIC.Button, { 'data-testid': 'restore-from-file', icon: 'upload', disabled: importing,
            onClick: () => pickTextFile('.json,application/json', (txt) => handleImport(txt)) }, __('dmRestoreFile', 'Restore from file…'))
        ),
        React.createElement('p', { className: 'ui-note' },
          vaultOn ? __('dmBackupHint', 'Keep the encrypted backup: it opens only with your password or recovery code. The JSON backup is not encrypted. "Restore from file" reads both.')
            : __('dmBackupHintPlain', 'The JSON backup is not encrypted: anyone with the file can read it.'))
      ),

      // ── Manual Import ────────────────────────────────────────────────────
      section === 'import' && React.createElement(UIC.Card, { title: __('dmManualImport', 'Manual Import'),
        subtitle: __('dmManualHint', 'Paste a JSON backup or CSV export. A full JSON backup restores all your data and reloads; a CSV/transaction list is added without replacing existing data.') },
        React.createElement('textarea', {
          value: importText,
          onChange: e => setImportText(e.target.value),
          'aria-label': __('dmManualImport', 'Manual Import'),
          placeholder: '[{"type":"buy","category":"crypto","symbol":"bitcoin","quantity":0.5,"price":45000,"date":"2024-01-15"}]',
          rows: 7, className: ['ui-input', 'ui-textarea'].join(' ')
        }),
        React.createElement('div', { className: 'ui-actions' },
          React.createElement(UIC.Button, { variant: 'primary', icon: 'upload', loading: importing, onClick: () => handleImport(), disabled: !importText.trim() },
            importing ? __('importing', 'Importing...') : __('importBtn', 'Import')),
          React.createElement(UIC.Button, { onClick: () => pickTextFile('.json,.csv,application/json,text/csv', setImportText) }, __('dmChooseFile', 'Choose file…')),
          importText.trim() && React.createElement(UIC.Button, { variant: 'quiet', icon: 'close', onClick: () => setImportText('') }, __('clearBtn', 'Clear'))
        )
      ),

      // ── Broker Import Wizard ─────────────────────────────────────────────
      section === 'broker' && (
        window.MaerminFeatures2
          ? React.createElement(window.MaerminFeatures2.BrokerImportWizard, {
              theme, t, addToast, workerUrl: apiKeys.cs2Worker, embedded: true,
              existing: transactions, // for duplicate detection in the mapping preview
              onImport: (txs) => {
                const newTxs = stampImport(txs.map((tx, i) => ({ id: (Date.now()+i).toString(), ...tx })), 'broker', transactions);
                setTransactions(prev => [...prev, ...newTxs]);
                if (window.MaerminAuditLog) window.MaerminAuditLog.record('data.import', `${newTxs.length} transaction(s) imported`);
                addToast(__('txImportedN', '{n} {n:transaction|transactions} imported', { n: newTxs.length }), 'success');
              }
            })
          : React.createElement('p', { className: ['ui-muted', 'is-error'].join(' ') },
              __('brokerModuleMissing', 'Broker Import module not loaded')
            )
      ),

      // Exchange read-only sync (WI-7): import crypto trades from Binance/Kraken/
      // Coinbase/Bitpanda. Keys are encrypted in the vault; sync is manual.
      section === 'broker' && window.MaerminExchangeSync && window.MaerminExchangeSync.Panel &&
        React.createElement(window.MaerminExchangeSync.Panel, {
          theme, t, workerUrl: apiKeys.cs2Worker, existing: transactions, portfolioId: writePortfolioId,
          onImport: (txs) => {
            const rows = stampImport(txs, 'exchange', transactions);
            setTransactions(prev => window.MaerminExchangeSync.appendNew(prev, rows));
            if (window.MaerminAuditLog) window.MaerminAuditLog.record('data.import', `${txs.length} exchange trade(s) imported`);
            addToast(__('exTradesImported', '{n} exchange {n:trade|trades} imported', { n: txs.length }), 'success');
          }
        }),

      // Crypto wallets by public address (P5-3.6): read-only balances through
      // the user's own Worker, compared with MAERMIN; nothing booked automatically.
      section === 'broker' && window.MaerminWallets && window.MaerminWallets.Panel &&
        React.createElement(window.MaerminWallets.Panel, { theme, workerUrl: apiKeys.cs2Worker, existing: transactions }),

      // Bank sync over FinTS (P5-3.4): balances, transactions and depot
      // statements through the user's own Worker; PIN and TAN never stored.
      section === 'broker' && window.MaerminBankSync && window.MaerminBankSync.Panel &&
        React.createElement(window.MaerminBankSync.Panel, {
          theme, workerUrl: apiKeys.cs2Worker, existing: transactions, portfolioId: writePortfolioId, addToast, formatAmount: (v, cur) => privacyMode ? '••••••' : window.MaerminI18n.num(v, 2, language) + ' ' + cur,
          onImport: (rows) => {
            const withIds = stampImport(rows.map((r) => ({ ...r, id: window.MaerminUtils.generateId(), portfolioId: writePortfolioId })), 'bank', transactions);
            setTransactions(prev => window.MaerminExchangeSync ? window.MaerminExchangeSync.appendNew(prev, withIds) : prev.concat(withIds));
            if (window.MaerminAuditLog) window.MaerminAuditLog.record('data.import', `${rows.length} bank booking(s) imported`);
            addToast(__('bsImported', '{n} bank {n:booking|bookings} imported', { n: rows.length }), 'success');
          }
        }),

      // Bring-your-own-key aggregators (P5-3.5): GoCardless Bank Account Data
      // and SnapTrade with the user's own keys (vault only), read-only.
      section === 'broker' && window.MaerminAggregators && window.MaerminAggregators.Panel &&
        React.createElement(window.MaerminAggregators.Panel, {
          theme, workerUrl: apiKeys.cs2Worker, existing: transactions, portfolioId: writePortfolioId, addToast,
          formatAmount: (v, cur) => privacyMode ? '••••••' : window.MaerminI18n.num(v, 2, language) + ' ' + cur,
          onImport: (rows) => {
            const withIds = stampImport(rows.map((r) => ({ ...r, id: window.MaerminUtils.generateId(), portfolioId: writePortfolioId })), 'aggregator', transactions);
            setTransactions(prev => window.MaerminExchangeSync ? window.MaerminExchangeSync.appendNew(prev, withIds) : prev.concat(withIds));
            if (window.MaerminAuditLog) window.MaerminAuditLog.record('data.import', `${rows.length} aggregator row(s) imported`);
            addToast(__('agImported', '{n} {n:row|rows} imported', { n: rows.length }), 'success');
          }
        }),

      // Recent imports with "Undo" (audit 2026-10-24 feature 3, import-runs.js).
      section !== 'export' && window.MaerminImportRuns && (() => {
        const IR = window.MaerminImportRuns;
        const runs = IR.list(IR.load(), transactions).filter(r => r.left > 0).slice(0, 10);
        if (!runs.length) return null;
        return React.createElement(UIC.Card, { title: __('irTitle', 'Recent imports'), subtitle: __('irHint', 'Undo moves the rows of that import that are still here to the Trash, where you can restore them for 30 days.'), 'data-testid': 'import-runs' },
          React.createElement('ul', { className: 'ui-import-runs' }, runs.map(r => React.createElement('li', { key: r.id, className: 'ui-import-runs__item', 'data-run': r.id },
            React.createElement('span', { className: 'ui-import-runs__what' },
              React.createElement('strong', null, importSourceLabel(r.source)), ' · ', window.MaerminI18n.date(r.at, 'dateTime')),
            React.createElement('span', { className: 'ui-muted num' }, r.left === r.count
              ? __('irRows', '{n} {n:row|rows}', { n: r.left })
              : __('irRowsLeft', '{n} of {total} rows left', { n: r.left, total: r.count })),
            React.createElement(UIC.Button, { size: 'sm', 'data-run-undo': r.id, onClick: () => undoImport(r, { transactions, setTransactions, addToast }) }, __('irUndo', 'Undo import'))))));
      })()
    );
  };

  // ========== IMPORT DIALOG ==========

  const Dialog = ({ text: importData, setText: setImportData, onClose, onImport, openWizard, t }) => {
    // R5.4: the shared dialog look; the field is named, the file picker is a labelled button
    const UIC = window.MaerminComponents;
    return React.createElement(window.MaerminUI.Overlay, {
      className: 'ui-modal-backdrop',
      onClose
    },
      React.createElement('div', {
        ...window.MaerminUI.dialogProps('dlg-import'),
        className: 'ui-modal'
      },
        React.createElement('header', { className: 'ui-modal__head' },
          React.createElement('h2', { id: 'dlg-import', className: 'ui-modal__title' }, t.importData || 'Import Data')),
        React.createElement('div', { className: ['ui-modal__body', 'ui-imp'].join(' ') },
          React.createElement('p', { className: 'ui-muted' },
            __('impWizardHint', 'A file from a bank or broker? The import wizard knows its format and checks for duplicates.'), ' ',
            React.createElement('button', { type: 'button', className: 'ui-link', 'data-testid': 'imp-to-wizard', onClick: openWizard }, __('impOpenWizard', 'Open the import wizard'))),
          React.createElement('p', { className: 'ui-muted' },
            t.importInstructions || 'Paste your transaction data in JSON or CSV format. Supported formats: JSON array, CSV with headers (type, category, symbol, quantity, price, date, fees)'),

          // Format examples
          React.createElement('details', { className: 'ui-sync-details' },
            React.createElement('summary', null, t.showExamples || 'Show format examples'),
            React.createElement('pre', { className: 'ui-imp__pre' }, `JSON:
[{"type":"buy","category":"crypto","symbol":"bitcoin","quantity":0.5,"price":45000,"date":"2024-01-15"}]

CSV:
type,category,symbol,quantity,price,date,fees
buy,crypto,bitcoin,0.5,45000,2024-01-15,10`)
          ),

          // Textarea for data
          React.createElement('textarea', {
            value: importData,
            onChange: (e) => setImportData(e.target.value),
            placeholder: t.pasteDataHere || 'Paste your data here...',
            'aria-label': t.importData || 'Import Data',
            className: ['ui-input', 'ui-textarea', 'ui-imp__data'].join(' ')
          }),

          // File upload
          React.createElement('div', { className: 'ui-bi-drop' },
            React.createElement('input', {
              type: 'file',
              accept: '.json,.csv',
              onChange: (e) => {
                const file = e.target.files[0];
                if (file) {
                  const reader = new FileReader();
                  reader.onload = (event) => {
                    setImportData(event.target.result);
                  };
                  reader.readAsText(file);
                }
              },
              className: 'sr-only',
              id: 'import-file-input'
            }),
            React.createElement('label', { htmlFor: 'import-file-input', className: 'ui-link' }, t.orUploadFile || 'Or click to upload a file (.json, .csv)')
          )
        ),

        React.createElement('footer', { className: 'ui-modal__foot' },
          React.createElement(UIC.Button, { onClick: () => { setImportData(''); onClose(); } }, t.cancel || 'Cancel'),
          React.createElement(UIC.Button, { variant: 'primary', onClick: onImport, disabled: !importData.trim() }, t.import || 'Import'))
      )
    );
  };

  const api = { DataManagementView, Dialog, importPasted, stampImport, undoImport };
  window.MaerminImportView = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
