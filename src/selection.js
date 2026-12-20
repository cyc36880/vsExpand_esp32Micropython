const vscode = require('vscode');

function selectedEntries(entry, selection, boardId) {
  const source = !entry?.uri || selection.some(item => item.uri?.toString() === entry.uri.toString())
    ? selection : [entry];
  const entries = [...new Map(source.filter(item => item.uri?.authority === boardId && item.uri.path !== '/')
    .map(item => [item.uri.path, item])).values()];
  return entries.filter(item => !entries.some(parent =>
    parent !== item && parent.type === vscode.FileType.Directory &&
    item.uri.path.startsWith(parent.uri.path + '/')));
}

module.exports = { selectedEntries };
