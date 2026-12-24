// ============================================================================
// MAERMIN — Add / edit transaction dialog  (window.MaerminTransactionDialog)
// ----------------------------------------------------------------------------
// The form for a trade, an option, a bond or a cash booking, moved out of
// renderer.js (REVIEW 2026-12 C-02). The renderer owns the form
// (newTransaction), saves it and closes the dialog; this file only draws it.
//   Dialog({ newTransaction, setNewTransaction,
//            isEditing, txMissing (fields flagged by the last save attempt),
//            initial (the form as it was opened: a changed one asks before it closes),
//            onClose, onSave,
//            transactions (without the one being edited), ... })
// Tested in test/transaction-dialog.test.js.
// ============================================================================
(function () {
  'use strict';
// Translation lookup (i18n.js): __('key', 'English fallback', { slot: value }).
function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  function Dialog(props) {
    const React = window.React;
    const {
      newTransaction, setNewTransaction, isEditing, txMissing, initial, onClose, onSave,
      portfolios, writePortfolioId, transactions, prices, equityState, currency, exchangeRate, fxAt, marketWorker,
      t, theme, categoryName, formatPrice, getCurrencySymbol
    } = props;
    // Fields flagged by the last save attempt that are still empty.
    const emptyNow = window.MaerminUtils.missingTxFields(newTransaction,
      newTransaction.category === 'options' ? (newTransaction.underlying || '') : undefined);
    const shownMissing = txMissing.filter(f => emptyNow.includes(f));
    const fieldNames = { symbol: t.symbol || 'Symbol', quantity: t.quantity || 'Quantity', price: t.pricePerUnit || 'Price per Unit' };
    const invalidProps = (f) => shownMissing.includes(f) ? { 'aria-invalid': true, 'aria-describedby': 'tx-missing' } : {};

    // P5-1.3: cash bookings (deposit, withdrawal, transfer, fee, tax, refunds,
    // interest charge) replace the trade fields with type, amount, currency,
    // date, note and - for a transfer - the other portfolio.
    const isCashTx = !!(window.MaerminLedger && window.MaerminLedger.isCash(newTransaction));
    // R5.1: the shared dialog look, fields, chips and buttons (ids and test hooks unchanged)
    const UIC = window.MaerminComponents;
    const INPUT = 'ui-input', SELECT = ['ui-input', 'ui-select'].join(' ');
    const fieldLabel = (id, text) => React.createElement('label', { htmlFor: id, className: 'ui-field__label' }, text);
    const field = (id, text, control, extra) => React.createElement('div', Object.assign({ className: 'ui-field' }, extra || {}), fieldLabel(id, text), control);
    const groupLabel = (id, text) => React.createElement('span', { id, className: 'ui-field__label' }, text);
    const setTx = (patch) => setNewTransaction(prev => ({ ...prev, ...patch }));
    const renderCashFields = () => {
      const UT = window.MaerminUtils;
      const isTr = newTransaction.type === 'transfer_out' || newTransaction.type === 'transfer_in';
      const here = newTransaction.targetPortfolioId || writePortfolioId;
      const others = portfolios.filter(p => p.id !== here);
      const kinds = ['deposit', 'withdrawal', 'transfer_out', 'fee', 'fee_refund', 'tax', 'tax_refund', 'interest_charge'];
      const kindLabel = (k) => k === 'transfer_out' ? __('txTransfer', 'Transfer to another portfolio') : UT.txTypeInfo(k, t).label;
      return React.createElement('div', { 'data-testid': 'tx-cash', className: 'ui-tx-fields' },
        field('tx-cash-type', __('txCashType', 'Booking'),
          React.createElement('select', { id: 'tx-cash-type', value: newTransaction.type === 'transfer_in' ? 'transfer_out' : newTransaction.type,
            onChange: (e) => setTx({ type: e.target.value, counterPortfolioId: e.target.value === 'transfer_out' ? (newTransaction.counterPortfolioId || (others[0] || {}).id || '') : newTransaction.counterPortfolioId }),
            className: SELECT },
            kinds.map(k => React.createElement('option', { key: k, value: k }, kindLabel(k))))),
        isTr && field('tx-cash-counter', __('txTransferTo', 'To portfolio'),
          others.length
            ? React.createElement('select', { id: 'tx-cash-counter', value: newTransaction.counterPortfolioId || '', onChange: (e) => setTx({ counterPortfolioId: e.target.value }), className: SELECT },
                React.createElement('option', { value: '' }, '—'),
                others.map(p => React.createElement('option', { key: p.id, value: p.id }, p.name)))
            : React.createElement('p', { role: 'note', className: 'ui-muted' }, __('txTransferNeedsTwo', 'Create a second portfolio first (Portfolio → Portfolios).'))),
        React.createElement('div', { className: 'ui-tx-pair' },
          field('tx-amount', __('txAmount', 'Amount'),
            React.createElement('input', { id: 'tx-amount', type: 'text', inputMode: 'decimal', value: newTransaction.amount == null ? '' : newTransaction.amount,
              onChange: (e) => setTx({ amount: e.target.value }), placeholder: window.MaerminI18n.num(0, { min: 2, max: 2 }), className: INPUT })),
          field('tx-cash-currency', t.currency || 'Currency',
            React.createElement('select', { id: 'tx-cash-currency', value: newTransaction.currency || 'EUR', onChange: (e) => setTx({ currency: e.target.value }), className: SELECT },
              ['EUR', 'USD'].map(c => React.createElement('option', { key: c, value: c }, c))))),
        field('tx-date', t.date || 'Date',
          React.createElement('input', { id: 'tx-date', type: 'date', value: newTransaction.date, onChange: (e) => setTx({ date: e.target.value }), className: INPUT })),
        field('tx-notes', t.notesOptional || 'Notes (optional)',
          React.createElement('input', { id: 'tx-notes', type: 'text', value: newTransaction.notes || '', onChange: (e) => setTx({ notes: e.target.value }), placeholder: t.notesPlaceholder || 'Optional notes...', className: INPUT }))
      );
    };

    // Escape, a click beside the dialog and Cancel: a changed form asks before
    // its entries are thrown away (one stray Escape used to lose everything).
    const requestClose = () => {
      const changed = initial && window.MaerminUtils.formChanged(initial, newTransaction);
      if (!changed || !(window.MaerminUI && window.MaerminUI.confirm)) { onClose(); return; }
      window.MaerminUI.confirm({
        title: isEditing ? (t.discardEditTitle || 'Discard your changes?') : (t.discardTxTitle || 'Discard this transaction?'),
        message: t.discardTxMessage || 'What you entered in this form will be lost.',
        confirmLabel: t.discard || 'Discard',
        cancelLabel: t.keepEditing || 'Keep editing',
        danger: true
      }).then(yes => { if (yes) onClose(); });
    };

    const qtyLabel = newTransaction.category === 'bonds' && newTransaction.type !== 'dividend' && newTransaction.type !== 'interest' ? __('bondNominal', 'Nominal value') : (t.quantity || 'Quantity');
    const priceLabel = newTransaction.category === 'bonds' && newTransaction.type !== 'dividend' && newTransaction.type !== 'interest' ? __('bondPricePct', 'Price in % of nominal') : (t.pricePerUnit || 'Price per Unit');
    const COMMODITIES = [
      { sym: 'GOLD',    label: __('cmdGold', 'Gold'),         unit: __('unitTroyOz', 'troy oz') },
      { sym: 'SILVER',  label: __('cmdSilver', 'Silver'),       unit: __('unitTroyOz', 'troy oz') },
      { sym: 'PLATINUM',label: __('cmdPlatinum', 'Platinum'),     unit: __('unitTroyOz', 'troy oz') },
      { sym: 'PALLADIUM',label: __('cmdPalladium', 'Palladium'),    unit: __('unitTroyOz', 'troy oz') },
      { sym: 'OIL',     label: __('cmdOilWti', 'Oil (WTI)'),    unit: __('unitBarrel', 'barrel') },
      { sym: 'BRENT',   label: __('cmdOilBrent', 'Oil (Brent)'),  unit: __('unitBarrel', 'barrel') },
      { sym: 'GAS',     label: __('cmdNatGas', 'Natural Gas'),  unit: 'MMBtu' },
      { sym: 'COPPER',  label: __('cmdCopper', 'Copper'),       unit: 'lb' },
      { sym: 'WHEAT',   label: __('cmdWheat', 'Wheat'),        unit: __('unitBushel', 'bushel') },
      { sym: 'CORN',    label: __('cmdCorn', 'Corn'),         unit: __('unitBushel', 'bushel') },
    ];

    const symbolControl = () =>
      // CS2 Skin Picker
      newTransaction.category === 'skins' && window.MaerminFeatures3?.CS2SkinPicker
        ? React.createElement('div', { className: 'ui-tx-picked-wrap' },
            React.createElement(window.MaerminFeatures3.CS2SkinPicker, {
              workerUrl: marketWorker, theme,
              selectedName: newTransaction.symbol,
              onSelect: ({ name, price, image }) => {
                // Skin search prices are USD: store full precision (no
                // premature rounding) and mark the tx currency USD so the
                // cost basis converts to EUR exactly like fetched prices.
                setNewTransaction(prev => ({ ...prev, symbol: name,
                  price: (price != null && price !== '') ? String(price) : prev.price,
                  currency: 'USD',
                  skinIconUrl: image || prev.skinIconUrl }));
              }
            }),
            newTransaction.symbol && React.createElement('div', { className: 'ui-picked' },
              newTransaction.skinIconUrl
                ? React.createElement('img', { src: newTransaction.skinIconUrl, alt: newTransaction.symbol, className: 'ui-picked__skin' })
                : React.createElement('div', { className: ['ui-picked__skin', 'is-empty'].join(' ') }, 'CS2'),
              React.createElement('div', { className: 'ui-rows__main' },
                React.createElement('b', null, newTransaction.symbol),
                newTransaction.price && React.createElement('span', { className: 'num' }, window.MaerminI18n.money(window.MaerminUtils.parseDecimal(newTransaction.price), 'USD', 2))
              )
            )
          )

      // Stock Symbol Picker
      : (newTransaction.category === 'stocks' || newTransaction.category === 'crypto') && window.MaerminFeatures3?.SymbolPicker
        ? React.createElement(window.MaerminFeatures3.SymbolPicker, {
            category: newTransaction.category,
            workerUrl: marketWorker,
            theme,
            selectedSymbol: newTransaction.symbol,
            selectedName: newTransaction.symbolName || '',
            onSelect: ({ symbol, ticker, name, logoUrl, exchange, manual }) => {
              if (!symbol) {
                setNewTransaction(prev => ({ ...prev, symbol: '', symbolName: '', symbolLogoUrl: '', symbolTyped: false }));
                return;
              }
              setNewTransaction(prev => ({
                ...prev,
                symbol,           // exact API symbol (CoinGecko ID or YF ticker)
                symbolName: name, // human-readable name stored for display
                symbolLogoUrl: logoUrl || '',
                symbolTyped: !!manual, // typed, no suggestion picked (UX-022)
              }));
            }
          })
      // Option contract fields: underlying + call/put + strike + expiry +
      // contract size. The contract symbol (tx.symbol) is derived on save
      // via MaerminOptions.contractSymbol, so no symbol picker is needed.
      : newTransaction.category === 'options'
        ? React.createElement('div', { className: 'ui-tx-fields' },
            React.createElement('input', {
              type: 'text', value: newTransaction.underlying || '',
              onChange: e => setNewTransaction(prev => ({ ...prev, underlying: e.target.value.toUpperCase() })),
              placeholder: __('underlyingPh', 'Underlying symbol: AAPL, SAP.DE...'), 'aria-label': __('underlyingAria', 'Underlying symbol'),
              className: INPUT
            }),
            React.createElement('div', { className: 'ui-tx-seg' },
              ['call', 'put'].map(ot => React.createElement(UIC.Chip, {
                key: ot,
                pressed: (newTransaction.optionType || 'call') === ot,
                onClick: () => setNewTransaction(prev => ({ ...prev, optionType: ot })),
                className: 'ui-tx-chip'
              }, ot === 'call' ? __('optCall', 'Call') : __('optPut', 'Put')))),
            React.createElement('div', { className: 'ui-tx-opt' },
              React.createElement(window.MaerminComponents.NumberInput, {
                value: newTransaction.strike || '', min: 0, step: 'any',
                onChange: e => setNewTransaction(prev => ({ ...prev, strike: e.target.value })),
                placeholder: __('strikePh', 'Strike'), 'aria-label': __('strikeAria', 'Strike price'),
                className: INPUT
              }),
              React.createElement('input', {
                type: 'date', value: newTransaction.expiry || '',
                onChange: e => setNewTransaction(prev => ({ ...prev, expiry: e.target.value })),
                title: __('expiryDate', 'Expiry date'), 'aria-label': __('expiryDate', 'Expiry date'),
                className: INPUT
              }),
              React.createElement(window.MaerminComponents.NumberInput, {
                value: newTransaction.contractSize || '', min: 1,
                onChange: e => setNewTransaction(prev => ({ ...prev, contractSize: e.target.value })),
                placeholder: __('sizePh', 'Size (100)'), 'aria-label': __('contractSize', 'Contract size'), title: __('contractSizeTitle', 'Contract size (shares per contract, default 100)'),
                className: [INPUT, 'ui-tx-size'].join(' ')
              })),
            React.createElement('p', { className: 'ui-note' },
              __('optHint', 'Quantity = number of contracts, price = premium per share. Buy = long / close a short, sell = write (short) / close a long.'))
          )
      : newTransaction.category === 'commodities'
        ? React.createElement('div', { className: 'ui-tx-fields' },
            // Preset buttons
            React.createElement('div', { className: 'ui-bi-chips' },
              COMMODITIES.map(c => React.createElement(UIC.Chip, {
                key: c.sym,
                pressed: newTransaction.symbol === c.sym,
                onClick: () => setNewTransaction(prev => ({ ...prev, symbol: c.sym, notes: prev.notes || `${c.label} (${c.unit})` })),
                className: 'ui-tx-preset'
              }, c.label))
            ),
            // Also allow free-text for ETFs like GLD, SLV
            React.createElement('input', {
              type: 'text', value: newTransaction.symbol,
              onChange: e => setNewTransaction(prev => ({ ...prev, symbol: e.target.value.toUpperCase() })),
              placeholder: __('cmdEtfPh', 'or enter ETF symbol: GLD, SLV, IAU...'), 'aria-label': t.symbol || 'Symbol',
              className: INPUT
            })
          )

      // Default fallback: plain text (for categories without picker)
      : React.createElement('input', {
          type: 'text', value: newTransaction.symbol,
          onChange: e => setNewTransaction(prev => ({ ...prev, symbol: e.target.value.toUpperCase() })),
          placeholder: __('symbolPh', 'Symbol...'), 'aria-label': t.symbol || 'Symbol',
          className: INPUT
        });

    return React.createElement(window.MaerminUI.Overlay, {
      className: 'ui-modal-backdrop',
      onClose: requestClose
    },
      React.createElement('div', {
        ...window.MaerminUI.dialogProps('dlg-transaction'),
        className: ['ui-modal', 'ui-modal--tx'].join(' ')
      },
        // Header with a close button (Phase 3: the dialog had none; Escape and
        // the backdrop were the only ways out on touch).
        React.createElement('header', { className: 'ui-modal__head' },
          React.createElement('h2', { id: 'dlg-transaction', className: 'ui-modal__title' },
            isEditing ? (t.editTransaction || 'Edit Transaction') : (t.addTransaction || 'Add Transaction')),
          React.createElement(UIC.IconButton, { size: 'sm', label: t.close || 'Close', onClick: requestClose, icon: 'close' })),

        React.createElement('div', { className: ['ui-modal__body', 'ui-tx'].join(' ') },
        // Portfolio selector — always shown as a select dropdown
        field('tx-portfolio', t.portfolio || 'Portfolio',
          React.createElement('select', {
            id: 'tx-portfolio',
            value: newTransaction.targetPortfolioId || writePortfolioId,
            onChange: e => setNewTransaction(prev => ({ ...prev, targetPortfolioId: e.target.value })),
            className: SELECT
          },
            portfolios.map(p =>
              React.createElement('option', { key: p.id, value: p.id }, p.name)
            )
          )
        ),

        // Type selector: Buy / Sell / Cash
        React.createElement('div', { className: 'ui-field' },
          groupLabel('tx-type-label', t.type || 'Type'),
          React.createElement('div', { role: 'group', 'aria-labelledby': 'tx-type-label', className: 'ui-tx-seg' },
            ['buy', 'sell'].map(type =>
              React.createElement(UIC.Chip, {
                key: type,
                pressed: newTransaction.type === type,
                onClick: () => setNewTransaction(prev => ({ ...prev, type })),
                className: ['ui-tx-chip', type === 'buy' ? 'is-buy' : 'is-sell'].join(' ')
              }, type === 'buy' ? (t.buy || 'Buy') : (t.sell || 'Sell'))
            ),
            // P5-1.3: a cash booking instead of a trade
            React.createElement(UIC.Chip, {
              key: 'cash', 'data-tx-mode': 'cash',
              pressed: isCashTx,
              onClick: () => setNewTransaction(prev => window.MaerminLedger.isCash(prev) ? prev : ({ ...prev, type: 'deposit', amount: prev.amount || '' })),
              className: 'ui-tx-chip'
            }, __('txCash', 'Cash'))
          )
        ),

        isCashTx ? renderCashFields() : React.createElement(React.Fragment, null,
        // Category selector: equal columns that wrap instead of squeezing the labels
        React.createElement('div', { className: 'ui-field' },
          groupLabel('tx-category-label', t.category || 'Category'),
          React.createElement('div', { role: 'group', 'aria-labelledby': 'tx-category-label', className: 'ui-tx-cats' },
            ['crypto', 'stocks', 'skins', 'commodities', 'options', 'bonds']
              .concat(window.MaerminCategories ? window.MaerminCategories.ids() : []).map(cat =>
              React.createElement(UIC.Chip, {
                key: cat,
                pressed: newTransaction.category === cat,
                onClick: () => setNewTransaction(prev => ({ ...prev, category: cat })),
                className: 'ui-tx-chip'
              }, categoryName(cat))
            )
          )
        ),

        // Symbol / Skin / Commodity Picker
        React.createElement('div', { className: 'ui-field' },
          React.createElement('span', { className: 'ui-field__label' }, t.symbol || 'Symbol'),
          symbolControl()),

        React.createElement('div', { className: 'ui-tx-pair' },
          field('tx-quantity', qtyLabel,
            React.createElement(window.MaerminComponents.NumberInput, {
              id: 'tx-quantity',
              ...invalidProps('quantity'),
              value: newTransaction.quantity,
              onChange: (e) => setNewTransaction(prev => ({ ...prev, quantity: e.target.value })),
              step: '0.0001',
              placeholder: '0.00',
              className: INPUT
            })),
          field('tx-price', priceLabel,
            React.createElement(window.MaerminComponents.NumberInput, {
              id: 'tx-price',
              ...invalidProps('price'),
              value: newTransaction.price,
              onChange: (e) => setNewTransaction(prev => ({ ...prev, price: e.target.value })),
              step: '0.01',
              placeholder: '0.00',
              className: INPUT
            }))),

        React.createElement('div', { className: 'ui-tx-pair' },
          field('tx-date', t.date || 'Date',
            React.createElement('input', {
              id: 'tx-date',
              type: 'date',
              value: newTransaction.date,
              onChange: (e) => setNewTransaction(prev => ({ ...prev, date: e.target.value })),
              className: INPUT
            })),
          field('tx-fees', t.feesOptional || 'Fees (optional)',
            React.createElement(window.MaerminComponents.NumberInput, {
              id: 'tx-fees',
              value: newTransaction.fees,
              onChange: (e) => setNewTransaction(prev => ({ ...prev, fees: e.target.value })),
              step: '0.01',
              placeholder: '0.00',
              className: INPUT
            }))),

        // P5-3.9: bond terms (when unknown) and accrued interest
        newTransaction.category === 'bonds' && (newTransaction.type === 'buy' || newTransaction.type === 'sell') && window.MaerminBonds && React.createElement(window.MaerminBonds.FormFields, {
          theme, form: newTransaction, currency,
          onChange: (patch) => setNewTransaction(prev => ({ ...prev, ...patch }))
        }),

        // P4-3: foreign withholding tax on a dividend
        newTransaction.type === 'dividend' && field('tx-wht', __('txWhtLabel', 'Withholding tax (optional, in {cur})', { cur: newTransaction.currency || currency }),
          React.createElement(React.Fragment, null,
            React.createElement('input', {
              id: 'tx-wht',
              type: 'text', inputMode: 'decimal',
              value: newTransaction.withholdingTax || '',
              onChange: (e) => setNewTransaction(prev => ({ ...prev, withholdingTax: e.target.value })),
              placeholder: window.MaerminI18n.num(0, { min: 2, max: 2 }),
              'aria-describedby': 'tx-wht-hint',
              className: INPUT
            }),
            React.createElement('p', { id: 'tx-wht-hint', className: 'ui-note' },
              __('txWhtHint', 'Tax the source country kept before paying out. The German tax view credits up to 15 % of the gross dividend.')))
        ),

        // Notes
        field('tx-notes', t.notesOptional || 'Notes (optional)',
          React.createElement('input', {
            id: 'tx-notes',
            type: 'text',
            value: newTransaction.notes,
            onChange: (e) => setNewTransaction(prev => ({ ...prev, notes: e.target.value })),
            placeholder: t.notesPlaceholder || 'Optional notes...',
            className: INPUT
          })
        ),

        // Currency selector
        React.createElement('div', { className: 'ui-field' },
          groupLabel('tx-currency-label', t.currency || 'Currency'),
          React.createElement('div', { role: 'group', 'aria-labelledby': 'tx-currency-label', className: 'ui-tx-seg' },
            ['EUR', 'USD'].map(cur =>
              React.createElement(UIC.Chip, {
                key: cur,
                pressed: newTransaction.currency === cur,
                onClick: () => setNewTransaction(prev => ({ ...prev, currency: cur })),
                className: 'ui-tx-chip'
              }, cur)
            ),
            // Any other trade currency (CHF, GBP, ...): converted to EUR at the
            // rate of the trade date (MaerminFxHistory, rates via the Worker).
            (() => {
              const FXH = window.MaerminFxHistory;
              const list = (FXH && FXH.fiatList) ? FXH.fiatList() : [];
              const cur = newTransaction.currency || 'EUR';
              const other = cur !== 'EUR' && cur !== 'USD';
              return React.createElement('select', {
                'aria-label': t.otherCurrency || 'Other currency',
                'data-testid': 'tx-currency-other',
                value: other ? cur : '',
                onChange: (e) => { if (e.target.value) setNewTransaction(prev => ({ ...prev, currency: e.target.value })); },
                className: [SELECT, 'ui-tx-other', other ? 'is-on' : ''].join(' ').trim()
              },
                React.createElement('option', { value: '' }, t.otherCurrency || 'Other…'),
                // keep a stored currency selectable even if it is not in the list (e.g. an imported one)
                (other && list.indexOf(cur) === -1 ? [cur] : []).concat(list).map(c => React.createElement('option', { key: c, value: c }, c))
              );
            })()
          ),
          (() => {
            const FXH = window.MaerminFxHistory;
            const cur = newTransaction.currency || 'EUR';
            if (cur === 'EUR' || cur === 'USD' || !FXH) return null;
            const d = newTransaction.date || window.MaerminUtils.todayISO();
            const res = FXH.txToEUR(1, cur, d, exchangeRate, fxAt);
            const show = (v) => (v >= 0.1 ? window.MaerminI18n.num(v, 4) : window.MaerminI18n.num(Number(v.toPrecision(4)), { min: 0, max: 10 }));
            const hasW = (marketWorker || '').trim().length > 5;
            return React.createElement('p', { 'data-testid': 'tx-currency-hint', className: 'ui-note' },
              res.status === 'exact' ? __('fxHintExact', '1 {cur} = {rate} EUR on {date} (rate of the trade date).', { cur, rate: show(res.value), date: window.MaerminI18n.date(d) })
                : res.status === 'approx' ? (FXH.hasHistory(cur)
                    ? (hasW ? __('fxHintLater', "The {cur} rate of the trade date is loaded after saving. Today's rate until then: 1 {cur} ≈ {rate} EUR.", { cur, rate: show(res.value) })
                            : __('fxHintNoWorker', "Without a Worker only today's rate is available: 1 {cur} ≈ {rate} EUR. Add a Worker URL in API Settings for the rate of the trade date.", { cur, rate: show(res.value) }))
                    : __('fxHintNoHistory', "No daily history for {cur}: today's rate is used for every date (1 {cur} ≈ {rate} EUR).", { cur, rate: show(res.value) }))
                : __('fxHintNone', 'No exchange rate for {cur} - the amount would be counted as EUR.', { cur }));
          })()
        ),

        // PLAN-EQUITY Package 5: selling employer shares - the match shares a sale
        // forfeits (that purchase's shares sold in the holding period)
        (() => {
          const EQ = window.MaerminEquity, EM = window.MaerminEquityMatch;
          if (!EQ || !EM || !equityState || newTransaction.type !== 'sell') return null;
          const sym = String(newTransaction.symbol || '').trim().toUpperCase();
          const plan = equityState.plans.find(p => p.ticker === sym);
          const qty = window.MaerminUtils.parseDecimal(newTransaction.quantity) || 0;
          if (!plan || !(qty > 0)) return null;
          const pv = EM.forfeitPreview(equityState, transactions, {
            portfolioId: newTransaction.targetPortfolioId || writePortfolioId, symbol: plan.ticker, quantity: qty, date: newTransaction.date || window.MaerminUtils.todayISO()
          });
          if (!(pv.units > 0)) return null;
          const px = prices[plan.ticker] || prices[plan.ticker.toLowerCase()];
          return React.createElement('p', { role: 'status', 'data-testid': 'tx-match-forfeit', className: ['ui-callout', 'ui-callout--warn'].join(' ') },
            __('eqSellForfeit', 'Selling these shares forfeits {n} unvested match shares (≈ {value}).', {
              n: window.MaerminI18n.num(pv.units, { min: 0, max: 4 }), value: px ? `${formatPrice(pv.units * px)} ${getCurrencySymbol()}` : '–' }));
        })(),

        // Total display
        newTransaction.quantity && newTransaction.price && React.createElement('div', { className: 'ui-tx-total' },
          React.createElement('span', null, t.total || 'Total'),
          React.createElement('b', { className: 'num' },
            `${window.MaerminI18n.num((window.MaerminUtils.parseDecimal(newTransaction.quantity) || 0) * (window.MaerminUtils.parseDecimal(newTransaction.price) || 0), 2)} ${newTransaction.currency || 'EUR'}`
          )
        ),

        // Which required fields are still empty after a save attempt.
        shownMissing.length ? React.createElement('p', {
          id: 'tx-missing', role: 'alert', className: ['ui-callout', 'ui-callout--error', 'ui-tx-missing'].join(' ')
        }, `! ${t.fillInFields || 'Please fill in'}: ${shownMissing.map(f => fieldNames[f]).join(', ')}`) : null
        )),

        // Buttons: always in view in the dialog foot while the body scrolls
        React.createElement('footer', { className: 'ui-modal__foot' },
          React.createElement(UIC.Button, { onClick: requestClose }, t.cancel || 'Cancel'),
          React.createElement(UIC.Button, { variant: 'primary', onClick: () => onSave(), 'data-tx-save': true },
            isEditing
              ? (t.saveChanges || 'Save Changes')
              : isCashTx ? __('txAddBooking', 'Add booking')
              : (newTransaction.type === 'buy' ? (t.addBuy || 'Add Buy') : (t.addSell || 'Add Sell')))
        )
      )
    );
  }

  var api = { Dialog: Dialog };
  if (typeof window !== 'undefined') window.MaerminTransactionDialog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
