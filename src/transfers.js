const vscode = require('vscode');
const { basename, dirname } = require('node:path/posix');
const fs = require('node:fs/promises');
const { selectedEntries } = require('./selection');

const uriList = 'text/uri-list';
const deviceSelection = 'application/vnd.esp32-micropython.selection';

async function statIfPresent(fs, uri) {
  try {
    return await fs.stat(uri);
  } catch (error) {
    if (error.code !== 'FileNotFound') throw error;
    return undefined;
  }
}

function registerTransfers(files, scheme, getSelection, log) {
  function requireDevice() {
    if (!files.device) throw new Error('请先连接 ESP32。');
    if (files.running) throw new Error('请先释放串口，再传输文件。');
    return files.device;
  }

  async function transfer(title, entries, sourceFS, targetFS, destination) {
    const device = requireDevice();
    const uploading = targetFS === files;
    let overwriteAll = false;
    let transferred = 0;
    let skipped = 0;
    let failed = 0;

    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title, cancellable: true
    }, async (progress, token) => {
      const cancelled = () => token.isCancellationRequested || files.device !== device;
      const jobs = [];
      const blocked = new Set();
      const reportFailure = (path, error) => {
        failed++;
        log.appendLine(`[${title}] ${path}：${error.message}`);
      };

      async function scan(entry, folder) {
        if (cancelled()) return;
        const name = entry.name ?? basename(entry.uri.path);
        try {
          const invalidOnWindows = !uploading && process.platform === 'win32' &&
            (/[<>:"|?*\x00-\x1f]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name));
          if (!name || name === '.' || name === '..' || /[/\\\x00]/.test(name) || invalidOnWindows) {
            throw new Error('无效的文件名。');
          }
          progress.report({ message: `正在扫描 ${entry.uri?.path ?? name}` });
          const target = vscode.Uri.joinPath(folder, name);
          const info = entry.data ? { type: vscode.FileType.File, size: 1 } : await sourceFS.stat(entry.uri);
          if (info.type & vscode.FileType.SymbolicLink) {
            skipped++;
            return;
          }
          const directory = info.type === vscode.FileType.Directory;
          const weight = directory ? 1 : Math.max(1, info.size || 0);
          jobs.push({ entry, target, directory, weight });
          if (directory && !cancelled()) {
            for (const [name] of await sourceFS.readDirectory(entry.uri)) {
              if (name !== '.' && name !== '..') {
                await scan({ uri: vscode.Uri.joinPath(entry.uri, name), name }, target);
              }
            }
          }
        } catch (error) {
          if (!cancelled()) reportFailure(entry.uri?.path ?? name, error);
        }
      }

      for (const entry of entries) await scan(entry, destination);
      const total = jobs.reduce((sum, job) => sum + job.weight, 0);
      let completed = 0;
      let shown = 0;

      function status(path, action, bytes = 0) {
        const value = total ? Math.floor(100 * (completed + bytes) / total) : 100;
        const percent = Math.max(shown, Math.min(100, value));
        progress.report({ increment: percent - shown, message: `${percent}% · ${action} ${path}` });
        shown = percent;
      }

      async function copy(job) {
        const { entry, target, directory, weight } = job;
        const path = uploading ? target.path : entry.uri.path;
        if (blocked.has(dirname(target.path))) {
          if (directory) blocked.add(target.path);
          else skipped++;
          return;
        }
        status(path, directory ? '检查目录' : '检查目标');
        const existing = await statIfPresent(targetFS, target);
        if (cancelled()) return;
        if (directory) {
          if (existing?.type === vscode.FileType.Directory) return;
          if (existing) throw new Error('目标存在同名文件。');
          status(path, '创建目录');
          await targetFS.createDirectory(target);
          return;
        }
        if (existing && existing.type !== vscode.FileType.File) throw new Error('目标存在同名文件夹或符号链接。');
        if (existing && !overwriteAll) {
          status(path, '等待覆盖确认');
          const answer = await vscode.window.showWarningMessage(
            `覆盖目标中的 ${target.path}？`, { modal: true }, '覆盖', '全部覆盖', '跳过'
          );
          if (answer === '全部覆盖') overwriteAll = true;
          else if (answer !== '覆盖') {
            skipped++;
            return;
          }
        }
        if (cancelled()) return;
        const action = uploading ? '正在上传' : '正在下载';
        const operation = {
          token,
          onProgress: bytes => status(path, action, Math.max(0, Math.min(weight - 1, bytes)))
        };
        status(path, uploading ? '读取本地文件' : action);
        const content = entry.data ? await entry.data() : await sourceFS.readFile(entry.uri, operation);
        if (cancelled()) return;
        if (uploading) {
          status(path, action);
          await files.writeFile(target, content, { create: true, overwrite: Boolean(existing) }, operation);
        } else {
          status(path, '写入本地文件');
          await fs.writeFile(target.fsPath, content, { flag: existing ? 'w' : 'wx' });
        }
        transferred++;
      }

      for (const job of jobs) {
        if (cancelled()) break;
        try {
          await copy(job);
        } catch (error) {
          if (cancelled()) break;
          if (job.directory) blocked.add(job.target.path);
          reportFailure(job.target.path, error);
        }
        if (cancelled()) break;
        completed += job.weight;
        status(job.target.path, '处理完毕');
      }
      const summary = `${title}：${transferred} 个文件完成，${skipped} 个跳过，${failed} 项失败${cancelled() ? '，已取消' : ''}。`;
      log.appendLine(summary);
      if (failed) vscode.window.showWarningMessage(summary);
      else vscode.window.showInformationMessage(summary);
    });
  }

  function upload(entries, target) {
    const device = requireDevice();
    const destination = target?.type === vscode.FileType.Directory ? target.uri : device.root;
    if (destination.authority !== device.boardId) throw new Error('请重新选择上传目标。');
    return transfer('上传到 ESP32', entries, vscode.workspace.fs, files, destination);
  }

  async function download(entries) {
    requireDevice();
    if (!entries.length) {
      vscode.window.showInformationMessage('请在 ESP32 设备文件树中选择要下载的文件或文件夹。');
      return;
    }
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      openLabel: '下载到此文件夹', availableFileSystems: ['file']
    });
    if (picked?.length) await transfer('从 ESP32 下载', entries, files, vscode.workspace.fs, picked[0]);
  }

  return {
    dragMimeTypes: [deviceSelection],
    dropMimeTypes: [deviceSelection, uriList, 'files'],
    handleDrag(entries, data, token) {
      if (!files.device || token.isCancellationRequested) return;
      const selected = selectedEntries(undefined, entries, files.device.boardId);
      if (selected.length) data.set(deviceSelection, new vscode.DataTransferItem(selected));
    },
    async handleDrop(target, data, token) {
      try {
        if (token.isCancellationRequested) return;
        const device = requireDevice();
        const dragged = data.get(deviceSelection)?.value;
        if (Array.isArray(dragged)) {
          if (target?.downloadTarget) await download(selectedEntries(undefined, dragged, device.boardId));
          return;
        }
        if (target?.downloadTarget) return;
        const entries = [];
        const seen = new Set();
        function add(entry) {
          const key = entry.uri?.toString() ?? entry.name;
          if (!seen.has(key)) {
            seen.add(key);
            entries.push(entry);
          }
        }
        const list = await data.get(uriList)?.asString();
        if (list) {
          for (const line of list.split(/\r?\n/)) {
            if (!line.trim() || line.startsWith('#')) continue;
            const uri = vscode.Uri.parse(line);
            if (uri.scheme === 'file') add({ uri });
          }
        }
        for (const [, item] of data) {
          const file = item.asFile();
          if (!file) continue;
          if (file.uri?.scheme === 'file') add({ uri: file.uri });
          else if (!file.uri) add({ name: file.name, type: vscode.FileType.File, data: () => file.data() });
        }
        if (token.isCancellationRequested) return;
        if (!entries.length) {
          vscode.window.showInformationMessage('没有收到本地文件。请右键目标目录，选择「上传文件」或「上传文件夹」。');
          return;
        }
        const destination = target?.type === vscode.FileType.File
          ? { type: vscode.FileType.Directory, uri: target.uri.with({ path: dirname(target.uri.path) }) }
          : target;
        await upload(entries, destination);
      } catch (error) {
        log.appendLine(error.message);
        vscode.window.showErrorMessage(error.message);
      }
    },
    async pickUpload(target, { folders = false } = {}) {
      const device = requireDevice();
      // On Windows a mixed file/folder dialog only allows folders.
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: !folders, canSelectFolders: folders, canSelectMany: true,
        openLabel: folders ? '上传文件夹' : '上传文件', availableFileSystems: ['file']
      });
      if (!picked?.length) return;
      if (device !== files.device) throw new Error('设备连接已变化，请重新选择上传目标。');
      await upload(picked.map(uri => ({ uri })), target);
    },
    async download(entry) {
      const device = requireDevice();
      await download(selectedEntries(entry, getSelection(), device.boardId)
        .filter(item => item.uri.scheme === scheme));
    },
    async copyContent(entry) {
      requireDevice();
      if (!entry || entry.type !== vscode.FileType.File) return;
      const bytes = await files.readFile(entry.uri);
      let content;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (content.includes('\x00')) throw new Error('binary');
      } catch {
        throw new Error('此文件无法复制为 UTF-8 文本，请使用下载。');
      }
      await vscode.env.clipboard.writeText(content);
      vscode.window.showInformationMessage(`已复制 ${entry.name ?? basename(entry.uri.path)} 的文件内容。`);
    }
  };
}

module.exports = { registerTransfers };
