const vscode = require('vscode');
const { posix } = require('node:path');

async function moduleFile(files, uri, module, level, token) {
  const candidates = [];
  let directory = posix.dirname(uri.path);
  if (level) {
    for (let index = 1; index < level; index++) directory = posix.dirname(directory);
  }
  const roots = level ? [directory] : [...new Set([directory, '/', '/lib'])];
  for (const root of roots) {
    const base = posix.join(root, ...module.split('.').filter(Boolean));
    if (module) candidates.push(base + '.py');
    candidates.push(posix.join(base, '__init__.py'));
  }
  for (const path of candidates) {
    if (token.isCancellationRequested) return;
    const target = uri.with({ path });
    const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === target.toString());
    if (open) return target;
    try {
      if ((await files.stat(target)).type === vscode.FileType.File) return target;
    } catch (error) {
      if (!['FileNotFound', 'FileNotADirectory'].includes(error.code)) throw error;
    }
  }
}

function registerDefinitions(scheme, files, analyze) {
  return vscode.languages.registerDefinitionProvider({ scheme, language: 'python' }, {
    async provideDefinition(document, position, token) {
      const device = files.device;
      if (!device || document.uri.authority !== device.boardId || files.running) return;

      const cancelled = () => token.isCancellationRequested || files.device !== device || files.running;
      const location = (uri, [line, column] = [0, 0]) =>
        new vscode.Location(uri, new vscode.Position(line, column));
      const visited = new Set();

      async function follow(uri, result) {
        if (!result || cancelled()) return;
        if (result.location) return location(uri, result.location);
        const { module, level, members } = result;
        const key = JSON.stringify([uri.path, module, level, members]);
        if (visited.has(key) || visited.size >= 12) return;
        visited.add(key);

        const target = await moduleFile(files, uri, module, level, token);
        if (cancelled()) return;
        if (target && !members.length) return location(target);
        if (target) {
          const moduleDocument = await vscode.workspace.openTextDocument(target);
          if (cancelled()) return;
          const next = await analyze(device.python, { source: moduleDocument.getText(), members });
          const match = await follow(target, next);
          if (match) return match;
        }
        if (!members.length || cancelled()) return;
        const submodule = [module, members[0]].filter(Boolean).join('.');
        return follow(uri, { module: submodule, level, members: members.slice(1) });
      }

      try {
        const result = await analyze(device.python, {
          source: document.getText(), position: [position.line, position.character]
        });
        return await follow(document.uri, result);
      } catch (error) {
        if (!cancelled()) files.output.appendLine(`[跳转到定义] ${error.message}`);
      }
    }
  });
}

module.exports = { registerDefinitions };
