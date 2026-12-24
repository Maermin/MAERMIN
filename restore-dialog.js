// ============================================================================
// MAERMIN — Check and restore a backup  (window.MaerminRestoreDialog)
// ----------------------------------------------------------------------------
// One dialog for both kinds of backup file (encrypted vault backup, full JSON
// backup). It opens the file first - an encrypted one with its password or
// recovery code - and says what is in it: how many bookings, the newest one, and
// how many of the current bookings it does not have. Nothing is changed until
// "Restore this backup" is pressed, so it doubles as a test of a backup.
//
// On a device with sync the user chooses what happens to the synced data; the
// next sync carries it out (MaerminSync.prepareRestore).
//
//   kind(obj) -> 'vault' | 'full' | null
//   report(store, currentTxs) -> { count, newest, missing }   (pure)
//   restore({ obj, secret, mode }) -> Promise   writes the data; then reload
//   Dialog                                       React component
// Tested in test/restore-dialog.test.js and test/e2e/sync.e2e.mjs.
// ============================================================================
(function () {
  'use strict';
  function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  function kind(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (obj.format === 'maermin-vault-backup') return 'vault';
    return obj.store && typeof obj.store === 'object' ? 'full' : null;
  }

  // store: { storageKey: raw string }. count is null when the bookings cannot be read.
  function report(store, current) {
    var txs = null;
    try { txs = store && store.transactions !== undefined ? JSON.parse(store.transactions) : []; } catch (e) { txs = null; }
    if (!Array.isArray(txs)) return { count: null, newest: null, missing: null };
    var newest = null, ids = {};
    txs.forEach(function (tx) {
      if (!tx) return;
      if (tx.id != null) ids[String(tx.id)] = true;
      var d = String(tx.date || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (!newest || d > newest)) newest = d;
    });
    var missing = (current || []).filter(function (tx) { return tx && tx.id != null && !ids[String(tx.id)]; }).length;
    return { count: txs.length, newest: newest, missing: missing };
  }

  function syncs() { var S = window.MaerminSync; var c = S && S.getConfig && S.getConfig(); return !!(c && c.provider); }

  // Resolves once everything is stored. When that fails, the data from before is
  // back (an encrypted restore never touched it) and the promise rejects.
  function restore(opts) {
    var S = window.MaerminStorage, SY = window.MaerminSync, B = window.MaerminBackup, M = window.MaerminMigrations;
    var vault = kind(opts.obj) === 'vault';
    var resume = SY && SY.pause ? SY.pause() : function () {};
    var undo = SY && SY.prepareRestore && (vault || syncs()) ? SY.prepareRestore(opts.mode || null) : function () {};
    var stored = function () { return S && S.settle ? S.settle() : Promise.resolve(true); };
    var work;
    if (vault) {
      // settings do not sync: when newer synced data is kept, so are they
      work = S.importEncryptedBackup(opts.obj, opts.secret, { keepSettings: opts.mode === 'merge' });
    } else {
      var before = B.snapshot(), version = M ? M.getVersion() : null;
      work = new Promise(function (resolve) {
        if (B.restore(opts.obj) < B.summary(opts.obj).keyCount) throw new Error('storage-full');
        resolve(stored());
      }).then(function (ok) { if (!ok) throw new Error('storage-full'); }).catch(function (e) {
        B.restore(before);
        if (version != null) M.setVersion(version);
        return stored().then(function () { throw e; });
      });
    }
    return work.then(function () { return true; }, function (e) { undo(); resume(); throw e; });
  }

  function errorText(e) {
    var code = (e && e.message) || '', name = (e && e.name) || '';
    if (code === 'bad-password' || code === 'empty-password') return __('rbBadPassword', 'This password or recovery code does not open the backup. Use the one that was valid when the backup was made.');
    if (code === 'bad-backup') return __('backupInvalidFile', 'Invalid backup file');
    if (code === 'storage-full' || /quota/i.test(name + code)) return __('rbStorageFull', 'There is not enough storage in this browser for the backup. Your data is unchanged.');
    return __('restoreFailedMsg', 'Restore failed: {msg}', { msg: code || name || '?' });
  }

  // props: obj (an already opened file, optional), transactions (current),
  // onClose, onRestore({ obj, secret, mode })
  function Dialog(props) {
    var React = window.React, e = React.createElement, UI = window.MaerminUI, C = window.MaerminComponents, I = window.MaerminI18n;
    var fo = React.useState(props.obj || null), obj = fo[0], setObj = fo[1];
    var fs = React.useState(''), secret = fs[0], setSecret = fs[1];
    var fr = React.useState(function () { return kind(props.obj) === 'full' ? report(props.obj.store, props.transactions) : null; }), found = fr[0], setFound = fr[1];
    var fe = React.useState(''), error = fe[0], setError = fe[1];
    var fb = React.useState(false), busy = fb[0], setBusy = fb[1];
    var fm = React.useState('replace'), mode = fm[0], setMode = fm[1];
    var input = React.useRef(null), live = React.useRef(true);
    React.useEffect(function () { live.current = true; return function () { live.current = false; }; }, []);
    var type = kind(obj), synced = syncs();

    function load(text) {
      setFound(null); setSecret(''); setError('');
      var parsed = null;
      try { parsed = JSON.parse(text); } catch (x) { /* reported below */ }
      if (!kind(parsed)) { setObj(null); setError(__('backupInvalidFile', 'Invalid backup file')); return; }
      setObj(parsed);
      if (kind(parsed) === 'full') setFound(report(parsed.store, props.transactions));
    }
    function pick(ev) {
      var file = ev.target.files && ev.target.files[0];
      ev.target.value = ''; // the same file can be chosen again
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { if (live.current) load(String(reader.result || '')); };
      reader.readAsText(file);
    }
    function check(ev) {
      if (ev) ev.preventDefault();
      if (busy || !secret) return;
      setBusy(true); setError('');
      window.MaerminStorage.openEncryptedBackup(obj, secret).then(function (b) {
        if (!live.current) return;
        setBusy(false); setFound(Object.assign(report(b.data, props.transactions), { settings: b.settings ? 'ok' : b.settingsDamaged ? 'damaged' : 'none' }));
      }, function (x) { if (live.current) { setBusy(false); setError(errorText(x)); } });
    }
    var when = obj && (obj.exportedAt || obj.timestamp);
    function result() {
      var lines = [];
      if (found.count === null) lines.push(__('rbUnreadable', 'The backup opens, but its bookings cannot be read.'));
      else {
        lines.push(__('rbOpens', 'Opens. {n} {n:booking|bookings}.', { n: found.count }) + (found.newest ? ' ' + __('rbNewest', 'The newest one is from {date}.', { date: I.date(found.newest) }) : ''));
        if ((props.transactions || []).length) lines.push(found.missing
          ? __('rbMissing', '{n} of your current bookings {n:is|are} not in this file.', { n: found.missing })
          : __('rbComplete', 'All your current bookings are in it.'));
      }
      if (found.settings === 'ok') lines.push(__('rbSettings', 'Settings for tax, calculation and display are in it.'));
      if (found.settings === 'none') lines.push(__('rbNoSettings', 'Settings are not in it, for example the tax country. This device keeps its own: check them after restoring.'));
      if (found.settings === 'damaged') lines.push(__('rbBadSettings', 'Its settings cannot be read. This device keeps its own: check them after restoring.'));
      return e('div', { className: 'ui-callout' + (found.missing || found.count === null ? ' ui-callout--warn' : ''), role: 'status', 'data-testid': 'restore-report' },
        lines.map(function (l, i) { return e('div', { key: i }, i ? l : e('strong', null, l)); }));
    }
    function choice(value, title, text) {
      return e('label', { className: ['ui-check', 'ui-restore__opt'].join(' ') },
        e('input', { type: 'radio', name: 'restore-mode', value: value, checked: mode === value, onChange: function () { setMode(value); } }),
        e('span', null, title, e('span', { className: 'ui-note' }, text)));
    }
    return e(UI.Overlay, { onClose: props.onClose, className: 'ui-modal-backdrop' },
      e('div', Object.assign({}, UI.dialogProps('dlg-restore'), { className: 'ui-modal ui-modal--sm', 'data-testid': 'restore-dialog' }),
        e('header', { className: 'ui-modal__head' },
          e('h2', { id: 'dlg-restore', className: 'ui-modal__title' }, __('rbTitle', 'Check or restore a backup')),
          e(C.IconButton, { size: 'sm', label: __('close', 'Close'), onClick: props.onClose, icon: 'close' })),
        e('div', { className: ['ui-modal__body', 'ui-restore'].join(' ') },
          e('p', { className: 'ui-note' }, __('rbIntro', 'Choose a backup file. MAERMIN opens it and shows what is in it. Nothing changes until you restore it.')),
          e('div', { className: 'ui-actions' },
            e('input', { ref: input, type: 'file', accept: 'application/json,.json', className: 'sr-only', tabIndex: -1, 'aria-hidden': 'true', 'data-testid': 'restore-file', onChange: pick }),
            e(C.Button, { icon: 'upload', onClick: function () { input.current.click(); } }, obj ? __('rbOther', 'Choose another file') : __('rbChoose', 'Choose file')),
            obj ? e('span', { className: 'ui-note' }, when ? __('rbFrom', 'Backup from {when}', { when: I.date(when, 'dateTime') }) : __('rbNoDate', 'Backup without a date')) : null),
          type === 'vault' && !found ? e('form', { onSubmit: check, className: 'ui-restore__form' },
            e(C.Input, { type: 'password', label: __('rbSecret', 'Password or recovery code of the backup'), hint: __('rbSecretHint', 'The one that was valid when the backup was made.'), value: secret, error: error || undefined, autoComplete: 'off', 'data-testid': 'restore-secret', onChange: function (ev) { setSecret(ev.target.value); setError(''); } }),
            e('div', { className: 'ui-actions' }, e(C.Button, { type: 'submit', variant: 'primary', loading: busy, disabled: !secret }, __('rbCheck', 'Check backup'))))
            : error ? e('div', { className: 'ui-callout ui-callout--error', role: 'alert' }, error) : null,
          found ? result() : null,
          found && synced ? e('fieldset', { className: 'ui-restore__modes' },
            e('legend', { className: 'ui-field__label' }, __('rbSyncQuestion', 'This device syncs. What should happen to the synced data?')),
            choice('replace', __('rbReplace', 'Replace it with this backup'), __('rbReplaceText', 'On all your devices. Changes made since the backup are lost.')),
            choice('merge', __('rbMerge', 'Keep it and add what is missing'), __('rbMergeText', 'Newer data stays. Bookings that only the backup has come back.'))) : null,
          found ? e('p', { className: 'ui-note' }, synced && mode === 'merge'
            ? __('rbNoteMerge', 'The data on this device is replaced by the backup first; the next sync brings the newer data back.')
              + (type === 'vault' && found.settings === 'ok' ? ' ' + __('rbNoteKeepSettings', 'Settings of this device stay.') : '')
            : __('rbNote', 'Restoring replaces the data on this device. This cannot be undone.'),
            type === 'vault' ? ' ' + __('rbNoteVault', 'Afterwards this vault opens with the backup\'s password.') : null) : null),
        e('footer', { className: 'ui-modal__foot' },
          e(C.Button, { onClick: props.onClose }, __('close', 'Close')),
          found ? e(C.Button, { variant: 'danger', 'data-testid': 'restore-go', onClick: function () { props.onRestore({ obj: obj, secret: type === 'vault' ? secret : undefined, mode: synced ? mode : null }); } }, __('rbRestore', 'Restore this backup')) : null)));
  }

  var api = { kind: kind, report: report, restore: restore, errorText: errorText, Dialog: Dialog };
  if (typeof window !== 'undefined') window.MaerminRestoreDialog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
