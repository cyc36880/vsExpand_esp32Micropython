const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Module = require('node:module');

const uri = (path) => ({ scheme: 'esp32-mpy', authority: 'abcd', path,
  with: ({ path }) => uri(path), toString: () => 'esp32-mpy://abcd' + path });
const root = uri('/main.py');
const target = uri('/lib/touch.py');
const document = { uri: root, getText: () => 'import touch as touch_mod\ntouch_mod.calibrate()\n' };
let provider;
const vscode = {
  FileType: { File: 1 },
  Location: class { constructor(uri, position) { Object.assign(this, { uri, position }); } },
  Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
  languages: { registerDefinitionProvider(selector, value) {
    assert.deepEqual(selector, { scheme: 'esp32-mpy', language: 'python' });
    provider = value;
  } },
  workspace: { textDocuments: [document], async openTextDocument(found) {
    assert.equal(found.toString(), target.toString());
    return { getText: () => '# device source\n\ndef calibrate(): pass\n' };
  } }
};
const load = Module._load;
Module._load = function (id, ...args) { return id === 'vscode' ? vscode : load.call(this, id, ...args); };
const { registerDefinitions } = require('../src/definitions.js');
const files = {
  device: { python: process.argv[2] || 'python', boardId: 'abcd' },
  output: { appendLine(line) { throw new Error(line); } },
  async stat(request) {
    if (request.path === target.path) return { type: 1 };
    throw Object.assign(new Error(request.path), { code: 'FileNotFound' });
  }
};
registerDefinitions('esp32-mpy', files, async (python, query) => {
  const process = spawnSync(python, ['-B', path.resolve(__dirname, '../python/device.py')], {
    input: JSON.stringify({ action: 'definition', ...query }) + '\n', encoding: 'utf8'
  });
  assert.equal(process.status, 0, process.stderr);
  return JSON.parse(process.stdout.replace('ESP32_VSCODE_RESULT ', '')).value;
});
(async () => {
  const found = await provider.provideDefinition(document, { line: 1, character: 12 },
    { isCancellationRequested: false });
  assert.equal(found.uri.toString(), target.toString());
  assert.equal(found.position.line, 2);
  assert.equal(found.position.character, 4);
  console.log('PASS: VS Code definition provider follows touch_mod.calibrate to /lib/touch.py:3');
})().catch(error => { console.error(error); process.exitCode = 1; });
