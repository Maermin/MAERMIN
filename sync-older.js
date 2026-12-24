// ============================================================================
// MAERMIN — The synced copy is older  (window.MaerminSyncOlder)
// ----------------------------------------------------------------------------
// The sync stops when the copy at its destination went back in time and taking
// it over would remove something here (sync-engine.js, 'older-copy'). This
// dialog says what is at stake and carries out the answer. Closing it leaves
// everything as it is; the sync goes on waiting and Security & sync offers it
// again.
//
//   pending()     -> what the copy would cost, or null
//   lines(cost)   -> sentences for the dialog   (pure)
//   Dialog        React component: onClose, addToast
// Tested in test/sync-older-copy.test.js and test/e2e/sync.e2e.mjs.
// ============================================================================
(function () {
  'use strict';
  function __(k, f, v) { return (typeof window !== 'undefined' && window.MaerminI18n ? window.MaerminI18n : require('./i18n.js')).t(k, f, v); }

  function pending() {
    var S = window.MaerminSync, err = S && S.getState ? S.getState().lastError : null;
    return err && err.code === 'older-copy' && err.older ? err.older : null;
  }
  function lines(cost, names) {
    return [
      cost.missing ? __('soMissing', '{n} {n:booking is|bookings are} missing.', { n: cost.missing }) : '',
      cost.changed ? __('soChanged', '{n} {n:booking has|bookings have} an earlier version.', { n: cost.changed }) : '',
      cost.back ? __('soBack', '{n} deleted {n:booking is|bookings are} still there.', { n: cost.back }) : '',
      names ? __('soOther', 'Also different: {what}.', { what: names }) : ''
    ].filter(Boolean);
  }

  function Dialog(props) {
    var React = window.React, e = React.createElement, UI = window.MaerminUI, C = window.MaerminComponents, S = window.MaerminSync;
    var cost = React.useState(pending)[0];
    var fm = React.useState('combine'), mode = fm[0], setMode = fm[1];
    if (!cost) return null;
    function choice(value, title, text) {
      return e('label', { className: ['ui-check', 'ui-restore__opt'].join(' ') },
        e('input', { type: 'radio', name: 'older-mode', value: value, checked: mode === value, onChange: function () { setMode(value); } }),
        e('span', null, title, e('span', { className: 'ui-note' }, text)));
    }
    // Closed first: an open dialog holds back the result of a sync.
    function go() {
      props.onClose();
      S.resolveOlder(mode).then(function () {
        props.addToast(mode === 'copy' ? __('soDoneCopy', 'This device now has the older copy.') : __('soDoneKeep', 'Kept and uploaded. Sync is running again.'), 'success');
      }, function (x) { props.addToast(__('syncFailedMsg', 'Sync failed: {msg}', { msg: (x && x.message) || '?' }), 'error'); });
    }
    return e(UI.Overlay, { onClose: props.onClose, className: 'ui-modal-backdrop' },
      e('div', Object.assign({}, UI.dialogProps('dlg-sync-older'), { className: 'ui-modal ui-modal--sm', 'data-testid': 'sync-older' }),
        e('header', { className: 'ui-modal__head' },
          e('h2', { id: 'dlg-sync-older', className: 'ui-modal__title' }, __('soTitle', 'The synced copy is older')),
          e(C.IconButton, { size: 'sm', label: __('close', 'Close'), onClick: props.onClose, icon: 'close' })),
        e('div', { className: ['ui-modal__body', 'ui-restore'].join(' ') },
          e('p', { className: 'ui-note' }, __('soIntro', 'The copy at the sync destination is older than the last sync on this device. That happens when Dropbox or a NAS brings back an earlier version, or after a new Worker was set up. Nothing was changed; sync waits for your answer.')),
          e('div', { className: 'ui-callout ui-callout--warn', 'data-testid': 'sync-older-cost' },
            e('strong', null, __('soCost', 'In the older copy')),
            lines(cost, S.olderNames(cost.what)).map(function (l, i) { return e('div', { key: i }, l); })),
          e('fieldset', { className: 'ui-restore__modes' },
            e('legend', { className: 'ui-field__label' }, __('soQuestion', 'What should happen?')),
            choice('combine', __('soKeep', 'Keep the data on this device'), __('soKeepText', 'Bookings that only the older copy has are added. The result is uploaded for your other devices.')),
            choice('copy', __('soCopy', 'Use the older copy'), __('soCopyText', 'This device goes back to that state. What this device has beyond it is lost here and cannot be brought back.')))),
        e('footer', { className: 'ui-modal__foot' },
          e(C.Button, { onClick: props.onClose }, __('soLater', 'Decide later')),
          e(C.Button, { variant: mode === 'copy' ? 'danger' : 'primary', 'data-testid': 'sync-older-go', onClick: go }, mode === 'copy' ? __('soCopy', 'Use the older copy') : __('soGoKeep', 'Keep and sync')))));
  }

  var api = { pending: pending, lines: lines, Dialog: Dialog };
  if (typeof window !== 'undefined') window.MaerminSyncOlder = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
