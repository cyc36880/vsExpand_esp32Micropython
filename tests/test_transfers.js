const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const posix = require('node:path/posix');
const path = require('node:path');
const entry = (scheme, path) => ({
  scheme, path, authority: scheme === 'file' ? '' : 'board',
  fsPath: path, toString: () => scheme + ':' + path,
  with: ({ path }) => entry(scheme, path)
});
const real = new Map();
const board = new Map([['/', { type: 2 }], ['/lib', { type: 2 }]]);
const log = [];
let picked;
let selection = [];
const token = { isCancellationRequested: false };
const reports = [];
function fsFrom(map) {
  return {
    async stat(uri) {
      if (!map.has(uri.path)) throw Object.assign(new Error(uri.path), { code: 'FileNotFound' });
      return map.get(uri.path);
    },
    async readDirectory(uri) {
      return [...map].filter(([name]) => posix.dirname(name) === uri.path && name !== uri.path)
        .map(([name, { type }]) => [posix.basename(name), type]);
    },
    async readFile(uri) { return map.get(uri.path).content; },
    async createDirectory(uri) { map.set(uri.path, { type: 2 }); },
    async writeFile(uri, content) { map.set(uri.path, { type: 1, content }); }
  };
}
const vscode = {
  DataTransferItem: class { constructor(value) { this.value = value; } },
  FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
  ProgressLocation: { Notification: 1 },
  Uri: { joinPath: (parent, name) => parent.with({ path: posix.join(parent.path, name) }),
    parse: value => entry('file', value.slice('file:'.length))
  },
  workspace: { fs: fsFrom(real) },
  window: {
    withProgress: (_, run) => run({ report(report) { reports.push(report); } }, token),
    showOpenDialog: () => [picked],
    showWarningMessage: async () => '跳过',
    showErrorMessage: msg => { throw new Error(msg); },
    showInformationMessage() {}
  }
};
const originalLoad = Module._load;
Module._load = function (id, ...args) { return id === 'vscode' ? vscode : originalLoad.call(this, id, ...args); };
const { registerTransfers } = require('../src/transfers');
const { selectedEntries } = require('../src/selection');
const device = { root: entry('esp32-mpy', '/'), boardId: 'board' };
const files = { device, ...fsFrom(board) };
const transfers = registerTransfers(files, 'esp32-mpy', () => selection, { appendLine: msg => log.push(msg) });

(async () => {
  real.set('/drivers', { type: 2 });
  real.set('/drivers/display.py', { type: 1, content: Buffer.from('class Display: pass') });
  real.set('/image.gif', { type: 1, content: Buffer.from([0, 4, 255]) });
  const list = { asString: async () => 'file:/drivers\r\nfile:/image.gif', asFile: () => undefined };
  const payload = new Map([['text/uri-list', list]]);
  await transfers.handleDrop({ uri: entry('esp32-mpy', '/lib'), type: 2 }, payload, token);
  assert.equal(board.get('/lib/drivers/display.py').content.toString(), 'class Display: pass');
  assert.deepEqual(board.get('/lib/image.gif').content, Buffer.from([0, 4, 255]));
  const folder = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'esp32-download-'));
  try {
    picked = entry('file', folder.replaceAll('\\', '/'));
    real.set(picked.path, { type: 2 });
    // Use an existing destination child folder in both the workspace mock and disk.
    await fs.mkdir(path.join(folder, 'drivers'));
    real.set(posix.join(picked.path, 'drivers'), { type: 2 });
    selection = [
      { uri: entry('esp32-mpy', '/lib/drivers'), type: 2 },
      { uri: entry('esp32-mpy', '/lib/image.gif'), type: 1 }
    ];
    const child = { uri: entry('esp32-mpy', '/lib/drivers/display.py'), type: 1 };
    const root = { uri: entry('esp32-mpy', '/'), type: 2 };
    assert.deepEqual(selectedEntries(selection[1], [...selection, child, root], 'board'), selection);
    assert.deepEqual(selectedEntries(child, selection, 'board'), [child]);
    const drag = new Map();
    transfers.handleDrag([...selection, { downloadTarget: true }], drag, token);
    await transfers.handleDrop({ downloadTarget: true }, drag, token);
    assert.equal(await fs.readFile(path.join(folder, 'drivers/display.py'), 'utf8'), 'class Display: pass');
    assert.deepEqual(await fs.readFile(path.join(folder, 'image.gif')), Buffer.from([0, 4, 255]));
    assert.equal(log.filter(msg => msg.includes('2 个文件完成')).length, 2);
    assert.equal(reports.filter(report => report.message.startsWith('100%')).length, 2);
  } finally {
    for (const file of ['drivers/display.py', 'image.gif']) await fs.unlink(path.join(folder, file)).catch(() => {});
    await fs.rmdir(path.join(folder, 'drivers'));
    await fs.rmdir(folder);
  }
  const target = { uri: entry('esp32-mpy', '/lib'), type: 2 };
  vscode.window.showOpenDialog = async options => {
    assert.equal(options.canSelectFiles, true);
    assert.equal(options.canSelectFolders, false);
    assert.equal(options.canSelectMany, true);
    return [entry('file', '/drivers/display.py'), entry('file', '/extra.txt')];
  };
  real.set('/extra.txt', { type: 1, content: Buffer.from('test') });
  await transfers.pickUpload(target);
  assert.equal(board.get('/lib/display.py').content.toString(), 'class Display: pass');
  assert.equal(board.get('/lib/extra.txt').content.toString(), 'test');
  vscode.window.showOpenDialog = async options => {
    assert.equal(options.canSelectFiles, false);
    assert.equal(options.canSelectFolders, true);
    return [entry('file', '/drivers')];
  };
  await transfers.pickUpload(undefined, { folders: true });
  assert.equal(board.get('/drivers/display.py').content.toString(), 'class Display: pass');
  vscode.window.showOpenDialog = async () => undefined;
  const count = log.length;
  await transfers.pickUpload(target);
  assert.equal(log.length, count);
  console.log('PASS: separate file/folder dialogs, multi-file upload, root folder upload, cancellation, drag/drop and download');
})().catch(error => { console.error(error); process.exitCode = 1; });
