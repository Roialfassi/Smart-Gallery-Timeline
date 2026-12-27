'use strict';

/*
 * The application menu as a plain template. File commands are carried out by the page
 * (sgtNative.onMenu), so they stay disabled until it is listening.
 */

function menuTemplate({ pageReady, send, update, autoCheck, actions, isMac = false }) {
  const command = (label, name, accelerator) => ({ label, accelerator, enabled: pageReady, click: () => send(name) });

  let updateItem = { label: 'Check for Updates…', click: actions.checkForUpdates };
  if (update.state === 'downloading') {
    updateItem = { label: `Cancel Update Download (${update.percent}%)`, click: actions.cancelUpdate };
  } else if (update.state === 'installing') {
    updateItem = { label: 'Installing Update…', enabled: false };
  } else if (update.state === 'available') {
    updateItem = { label: `Update to ${update.version}…`, click: actions.checkForUpdates };
  }

  return [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: '&File',
      submenu: [
        command('New Project…', 'new-project', 'CmdOrCtrl+N'),
        command('Open Project…', 'open-project', 'CmdOrCtrl+O'),
        { type: 'separator' },
        command('Import Folders…', 'import-folders', 'CmdOrCtrl+I'),
        command('Import Photos…', 'import-files'),
        command('Refresh Library', 'refresh'),
        { type: 'separator' },
        command('Close Project', 'close-project'),
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: '&View',
      submenu: [
        { role: 'reload' }, { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
        { role: 'togglefullscreen' }, { role: 'toggleDevTools' },
      ],
    },
    {
      label: '&Help',
      submenu: [
        updateItem,
        {
          label: 'Check for Updates Automatically', type: 'checkbox', checked: autoCheck,
          click: (item) => actions.setAutoCheck(item.checked),
        },
        { label: 'Release Notes and Downloads', click: actions.openReleases },
        { type: 'separator' },
        { label: 'Open Logs Folder', click: actions.openLogs },
        { label: 'Copy Diagnostics', click: actions.copyDiagnostics },
        { type: 'separator' },
        { label: 'About Smart Gallery Timeline', click: actions.about },
      ],
    },
  ];
}

module.exports = { menuTemplate };
