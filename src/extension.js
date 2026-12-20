const vscode = require('vscode');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { registerDefinitions } = require('./definitions');
const { SerialTerminal } = require('./serial-terminal');
const { registerTransfers } = require('./transfers');
const { selectedEntries } = require('./selection');

const prefix = 'esp32MicroPython';
const scheme = 'esp32-mpy';
const invalidName = /[\/\\\x00-\x1f\x7f]/;
const type = mode => (mode & 0xf000) === 0x4000 ? vscode.FileType.Directory : vscode.FileType.File;

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function runPython(python, request, output, execution, operation) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [path.join(__dirname, '..', 'python', 'device.py')], {
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' }
    });
    let stdout = '';
    let stderr = '';
    let progressBuffer = '';
    let timedOut = false;
    const timeoutMs = ['read', 'write'].includes(request.action) ? 900_000 : 120_000;
    const timeout = execution ? undefined : setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      progressBuffer += chunk;
      const lines = progressBuffer.split('\n');
      progressBuffer = lines.pop();
      for (const line of lines) {
        if (line.startsWith('ESP32_PROGRESS ')) operation?.onProgress?.(Number(line.slice(15)));
        else stdout += line + '\n';
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (execution) output.append(chunk);
      stderr = (stderr + chunk).slice(-4096);
    });
    child.stdin.on('error', () => {}); // The child may exit before reading its request.
    child.on('error', error => {
      reject(new Error(`无法启动 Python：${python}（${message(error)}）`));
    });
    child.on('close', code => {
      clearTimeout(timeout);
      subscription?.dispose();
      if (!execution && stderr.trim()) output.appendLine(stderr.trim());
      if (execution?.closed || execution?.forced) {
        resolve(execution.forced ? 'forced' : 'closed');
        return;
      }
      if (timedOut) {
        reject(new Error('ESP32 操作超时，请检查串口连接后重试。'));
        return;
      }
      if (code !== 0) {
        if (stderr.includes("No module named 'mpremote'")) {
          reject(new Error(`所选 Python 环境缺少 mpremote：${python}。请在此环境中运行 python -m pip install mpremote。`));
        } else {
          reject(new Error(`Python 运行失败（退出码 ${code}）。请查看「ESP32 MicroPython」输出面板。`));
        }
        return;
      }
      const marker = 'ESP32_VSCODE_RESULT ';
      const result = (stdout + progressBuffer).split(/\r?\n/).findLast(line => line.startsWith(marker));
      try {
        const reply = JSON.parse(result?.slice(marker.length));
        if (reply.error !== undefined) {
          output.appendLine(`[${request.action}] ${reply.error}`);
          reject(Object.assign(new Error(reply.error || 'ESP32 未返回可用结果。'), { code: reply.code }));
        } else {
          resolve(reply.value);
        }
      } catch {
        reject(new Error('无法读取 ESP32 操作结果。'));
      }
    });
    const subscription = operation?.token?.onCancellationRequested?.(() => child.stdin.end('cancel\n'));
    const input = JSON.stringify({ ...request, cancellable: Boolean(operation?.token) }) + '\n';
    if (execution) {
      child.stdin.write(input);
      execution.attach(child);
    } else if (operation?.token) {
      child.stdin.write(input);
      if (operation.token.isCancellationRequested) child.stdin.end('cancel\n');
    } else {
      child.stdin.end(input);
    }
  });
}

async function selectPython() {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  let folder = activeUri && vscode.workspace.getWorkspaceFolder(activeUri);
  if (!folder && folders.length > 1) {
    folder = await vscode.window.showWorkspaceFolderPick({
      placeHolder: '选择提供 Python 解释器设置的项目'
    });
    if (!folder) return undefined;
  }
  folder ??= folders[0];
  const setting = vscode.workspace.getConfiguration(prefix, folder?.uri).get('pythonPath', 'python').trim();
  let python = setting || 'python';
  if (python.includes('${workspaceFolder}')) {
    if (!folder || folder.uri.scheme !== 'file') {
      throw new Error('请在本地项目中使用 ${workspaceFolder}，或填写 Python 的绝对路径。');
    }
    python = python.replaceAll('${workspaceFolder}', folder.uri.fsPath);
  }
  if (!path.isAbsolute(python) && /[\/\\]/.test(python)) {
    if (!folder || folder.uri.scheme !== 'file') throw new Error('相对 Python 路径需要本地项目。');
    python = path.resolve(folder.uri.fsPath, python);
  }
  return python;
}

class DeviceFileSystem {
  constructor(output) {
    this.output = output;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeFile = this.changed.event;
    this.pending = Promise.resolve();
  }

  watch() {
    return new vscode.Disposable(() => {});
  }

  async request(action, uri, args, execution, operation) {
    const device = this.device;
    if (!device || uri.authority !== device.boardId) {
      throw vscode.FileSystemError.Unavailable('请连接此文件所属的 ESP32。');
    }
    if (this.running && this.running !== execution) {
      throw vscode.FileSystemError.Unavailable('串口正在运行程序或接收终端输入。请先释放串口，再操作设备文件。');
    }

    const run = this.enqueue(async () => {
      if (this.device !== device) throw vscode.FileSystemError.Unavailable('ESP32 连接已断开。');
      if (operation?.token?.isCancellationRequested) throw new vscode.CancellationError();
      if (execution?.closed) return 'closed';
      try {
        return await runPython(device.python, {
          action, path: uri.path, port: device.port, boardId: device.boardId, ...args
        }, this.output, execution, operation);
      } catch (error) {
        if (error.code === 'ECANCELED') throw new vscode.CancellationError();
        const kinds = {
          ENOENT: 'FileNotFound', EEXIST: 'FileExists', ENOTDIR: 'FileNotADirectory',
          EISDIR: 'FileIsADirectory', EACCES: 'NoPermissions', EPERM: 'NoPermissions'
        };
        const kind = kinds[error.code];
        if (kind) throw vscode.FileSystemError[kind](uri);
        throw vscode.FileSystemError.Unavailable(
          `ESP32 ${device.port}：${message(error)}`
        );
      }
    });
    return run;
  }

  enqueue(callback) {
    const run = this.pending.then(callback);
    this.pending = run.catch(() => {});
    return run;
  }

  async stat(uri) {
    const info = await this.request('stat', uri);
    return { type: type(info.mode), size: info.size, ctime: 0, mtime: info.mtime };
  }

  async readDirectory(uri) {
    const entries = await this.request('list', uri);
    return entries.map(([name, mode]) => [name, type(mode)]);
  }

  async readFile(uri, operation) {
    return Buffer.from(await this.request('read', uri, undefined, undefined, operation), 'base64');
  }

  async writeFile(uri, content, options, operation) {
    await this.request('write', uri, { ...options, data: Buffer.from(content).toString('base64') }, undefined, operation);
    const change = options.create && !options.overwrite
      ? vscode.FileChangeType.Created
      : vscode.FileChangeType.Changed;
    this.emit([[uri, change]]);
  }

  async createDirectory(uri) {
    await this.request('mkdir', uri);
    this.emit([[uri, vscode.FileChangeType.Created]]);
  }

  async delete(uri, options, token) {
    try {
      await this.request('delete', uri, { recursive: options.recursive }, undefined, token ? { token } : undefined);
    } finally {
      // A recursive delete can remove some children before the device reports an error.
      this.refreshTree();
    }
    this.emit([[uri, vscode.FileChangeType.Deleted]]);
  }

  async rename(oldUri, newUri, options) {
    if (oldUri.authority !== newUri.authority) {
      throw vscode.FileSystemError.NoPermissions('无法跨设备重命名。');
    }
    await this.request('rename', oldUri, { target: newUri.path, overwrite: options.overwrite });
    this.emit([[oldUri, vscode.FileChangeType.Deleted], [newUri, vscode.FileChangeType.Created]]);
  }

  emit(changes) {
    this.changed.fire(changes.map(([uri, type]) => ({ uri, type })));
    this.refreshTree();
  }
}

class DeviceTree {
  constructor(files) {
    this.files = files;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
  }

  async getChildren(parent) {
    const root = this.files.device?.root;
    if (!root) return [];
    if (!parent) return [
      { uri: root, name: '设备根目录 /', type: vscode.FileType.Directory },
      { downloadTarget: true }
    ];
    const directory = parent.uri;
    try {
      const entries = await this.files.readDirectory(directory);
      return entries
        .filter(([name]) => name !== '.' && name !== '..')
        .sort(([a, aType], [b, bType]) => (bType - aType) || a.localeCompare(b))
        .map(([name, type]) => ({ name, type, uri: vscode.Uri.joinPath(directory, name) }));
    } catch (error) {
      if (!this.files.device || this.files.device.root !== root) return [];
      throw error;
    }
  }

  getTreeItem(entry) {
    if (entry.downloadTarget) {
      const item = new vscode.TreeItem('拖到这里下载到本地');
      item.id = 'esp32-download-target';
      item.contextValue = 'downloadTarget';
      item.iconPath = new vscode.ThemeIcon('cloud-download');
      return item;
    }
    const directory = entry.type === vscode.FileType.Directory;
    const root = entry.uri.path === '/';
    const item = new vscode.TreeItem(entry.uri, directory
      ? (root ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed)
      : vscode.TreeItemCollapsibleState.None);
    item.label = entry.name;
    item.contextValue = root ? 'deviceRoot' : directory ? 'deviceFolder' :
      entry.name.endsWith('.py') ? 'devicePython' : 'deviceFile';
    if (!directory) item.command = { command: 'vscode.open', title: '打开', arguments: [entry.uri] };
    return item;
  }
}

function activate(context) {
  const output = vscode.window.createOutputChannel('ESP32 MicroPython');
  const files = new DeviceFileSystem(output);
  const tree = new DeviceTree(files);
  let view;
  let terminal;
  const log = {
    append(text) { terminal?.append(text); output.append(text); },
    appendLine(text) { terminal?.appendLine(text); output.appendLine(text); }
  };
  files.output = log;
  const transfers = registerTransfers(files, scheme, () => view.selection, log);
  view = vscode.window.createTreeView(prefix + '.files', {
    treeDataProvider: tree, canSelectMany: true, dragAndDropController: transfers
  });
  files.refreshTree = () => tree.changed.fire(undefined);
  context.subscriptions.push(output, files.changed, tree.changed, view,
    vscode.workspace.registerFileSystemProvider(scheme, files, { isCaseSensitive: true }),
    registerDefinitions(scheme, files, (python, query) =>
      runPython(python, { action: 'definition', ...query }, log)));

  const setRunning = running => vscode.commands.executeCommand('setContext', prefix + '.running', running);
  context.subscriptions.push(new vscode.Disposable(() => {
    files.running?.close();
    terminal?.dispose();
  }));

  function showTerminal() {
    if (!terminal || terminal.closed) {
      terminal = new SerialTerminal(input => files.running?.write(input), closed => {
        if (terminal === closed) {
          terminal = undefined;
          files.running?.close();
        }
      });
    }
    terminal.show();
  }

  let changingConnection = false;
  async function setDevice(device) {
    files.device = device;
    view.description = device?.port;
    view.message = device ? undefined : '尚未连接';
    await vscode.commands.executeCommand('setContext', prefix + '.connected', Boolean(device));
    files.refreshTree();
  }

  function command(name, callback) {
    context.subscriptions.push(vscode.commands.registerCommand(prefix + '.' + name, async entry => {
      try {
        await callback(entry);
      } catch (error) {
        const showOutput = '查看串口终端';
        if (await vscode.window.showErrorMessage(message(error), showOutput) === showOutput) {
          showTerminal();
          log.appendLine(message(error));
        }
      }
    }));
  }

  command('connect', async () => {
    if (changingConnection || files.device) return;
    changingConnection = true;
    try {
      const python = await selectPython();
      if (!python) return;
      showTerminal();
      log.appendLine(`Python: ${python}`);
      const ports = await runPython(python, { action: 'ports' }, log);
      if (!ports.length) throw new Error('未检测到串口，请检查 USB 数据线和驱动。');
      const selected = await vscode.window.showQuickPick(
        ports.map(({ port, name }) => ({ label: port, description: name })),
        { placeHolder: '选择 ESP32 的 USB 串口' }
      );
      if (!selected) return;
      const port = selected.label;
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `正在连接 ESP32（${port}）`
      }, async () => {
        let boardId;
        try {
          boardId = await runPython(python, { action: 'probe', port }, log);
        } catch (error) {
          throw new Error(`无法连接 ${port}：${message(error)}。请关闭占用串口的程序，并确认设备已刷入 MicroPython。`);
        }
        if (typeof boardId !== 'string' || !/^[a-f0-9]+$/.test(boardId)) {
          throw new Error('设备未返回有效的 MicroPython 硬件标识。');
        }
        const root = vscode.Uri.from({ scheme, authority: boardId, path: '/' });
        await setDevice({ python, port, boardId, root });
      });
    } finally {
      changingConnection = false;
    }
  });

  command('disconnect', async () => {
    if (changingConnection || !files.device) return;
    changingConnection = true;
    try {
      files.running?.close();
      await setDevice(undefined);
      await files.pending;
    } finally {
      changingConnection = false;
    }
  });
  command('refresh', () => files.refreshTree());
  command('stop', () => files.running?.stop());
  command('upload', entry => transfers.pickUpload(entry));
  command('uploadFolder', entry => transfers.pickUpload(entry, { folders: true }));
  command('download', entry => transfers.download(entry));
  command('copyContent', entry => transfers.copyContent(entry));
  command('terminal', () => startSession('console'));
  command('boot', () => startSession('boot'));
  command('run', item => startSession('run', item));

  async function startSession(action, item) {
    showTerminal();
    if (files.running) return;
    const current = item?.uri ?? (item?.scheme === scheme ? item : undefined)
      ?? vscode.window.activeTextEditor?.document.uri;
    const device = files.device;
    if (!device) throw new Error('请先连接 ESP32。');
    if (action === 'run' && (!current || current.scheme !== scheme || !current.path.endsWith('.py'))) {
      throw new Error('请先打开 ESP32 上的 .py 文件。');
    }
    if (action === 'run' && current.path === '/main.py') {
      if (current.authority !== device.boardId) throw new Error('请连接该文件所属的 ESP32。');
      action = 'boot';
    }
    const uri = action === 'run' ? current : device.root;
    if (uri.authority !== device.boardId) throw new Error('请连接该文件所属的 ESP32。');
    const paths = action === 'boot' ? ['/boot.py', '/main.py'] : [uri.path];
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === scheme && document.uri.authority === device.boardId &&
          paths.includes(document.uri.path) && document.isDirty && !(await document.save())) {
        throw new Error('文件未保存，已取消在 ESP32 上运行。');
      }
    }
    if (files.running || files.device !== device) return;

    let child;
    let stopRequested = false;
    let interruptTimer;
    let forceTimer;
    const execution = {
      attach(process) {
        child = process;
        if (execution.closed) this.close();
        else if (stopRequested) this.stop();
      },
      write(data) {
        if (child && !execution.closed && !child.stdin.destroyed) child.stdin.write(data);
      },
      close() {
        if (action === 'run') {
          this.stop();
          return;
        }
        execution.closed = true;
        child?.stdin.end();
        if (child && !forceTimer) forceTimer = setTimeout(() => child.kill(), 1500);
      },
      stop() {
        if (action !== 'run') {
          this.close();
          return;
        }
        stopRequested = true;
        if (!child || forceTimer) return;
        log.appendLine('\n正在停止 ESP32 上的程序…');
        child.stdin.write('\x03');
        // A pending MicroPython timer callback can receive the first interrupt.
        interruptTimer = setTimeout(() => this.write('\x03'), 400);
        forceTimer = setTimeout(() => {
          execution.forced = true;
          child.kill();
        }, 4000);
      }
    };
    files.running = execution;
    try {
      await setRunning(true);
      const title = { run: `运行 ${uri.path}`, boot: '重启开发板，按上电顺序运行 boot.py 和 main.py', console: '正在连接串口终端。连接后可按 Enter 唤出 REPL，按 Ctrl+C 中断。' };
      log.appendLine(`\n[ESP32 ${device.port}] ${title[action]}`);
      const result = action === 'console'
        ? await files.enqueue(() => execution.closed ? 'closed' :
          runPython(device.python, { action, port: device.port }, log, execution))
        : await files.request(action, uri, {}, execution);
      const status = {
        finished: '程序执行结束。',
        stopped: '已停止程序。',
        closed: '串口已释放，可以操作设备文件。',
        forced: '已释放串口。设备未确认停止，如程序仍在运行，请按开发板的复位键。'
      };
      log.appendLine(`\n${status[result]}`);
    } finally {
      clearTimeout(interruptTimer);
      clearTimeout(forceTimer);
      files.running = undefined;
      await setRunning(false);
      // Auto-refresh would send Ctrl+C and could interrupt main.py immediately
      // after a normal reboot or console session.
    }
  }

  async function create(entry, directory) {
    const root = files.device?.root;
    if (!root) return;
    const parent = entry?.type === vscode.FileType.Directory ? entry.uri : root;
    const name = await vscode.window.showInputBox({
      prompt: directory ? `在 ${parent.path} 新建文件夹` : `在 ${parent.path} 新建文件，例如 main.py`,
      validateInput: value => {
        if (!value.trim() || value === '.' || value === '..' || invalidName.test(value)) {
          return '请输入单个有效名称。';
        }
      }
    });
    if (!name) return;
    const uri = vscode.Uri.joinPath(parent, name);
    if (directory) {
      await files.createDirectory(uri);
    } else {
      await files.writeFile(uri, new Uint8Array(), { create: true, overwrite: false });
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  }

  command('newFile', () => create(undefined, false));
  command('newFolder', () => create(undefined, true));
  command('newFileHere', entry => create(entry, false));
  command('newFolderHere', entry => create(entry, true));
  command('delete', async entry => {
    const device = files.device;
    if (!device || files.running) return;
    const entries = selectedEntries(entry?.uri ? entry : undefined, view.selection, device.boardId);
    if (!entries.length) return;
    const paths = entries.slice(0, 8).map(item => item.uri.path).join('\n');
    const more = entries.length > 8 ? `\n另有 ${entries.length - 8} 项` : '';
    const deleteLabel = '删除';
    const confirmation = await vscode.window.showWarningMessage(
      `从 ESP32 永久删除 ${entries.length} 项？`,
      { modal: true, detail: paths + more + (entries.some(item => item.type === vscode.FileType.Directory)
        ? '\n\n文件夹中的内容也会被删除。' : '') },
      deleteLabel
    );
    if (confirmation !== deleteLabel) return;
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title: '从 ESP32 删除', cancellable: true
    }, async (progress, token) => {
      let removed = 0;
      let failed = 0;
      for (const item of entries) {
        if (token.isCancellationRequested || files.device !== device) break;
        progress.report({ message: `${Math.floor((removed + failed) * 100 / entries.length)}% · 正在删除 ${item.uri.path}` });
        try {
          await files.delete(item.uri, { recursive: item.type === vscode.FileType.Directory }, token);
          removed++;
        } catch (error) {
          if (token.isCancellationRequested) break;
          failed++;
          log.appendLine(`[删除] ${item.uri.path}：${message(error)}`);
        }
        progress.report({ increment: 100 / entries.length });
      }
      const summary = `已删除 ${removed} 项，${failed} 项失败${token.isCancellationRequested ? '，已取消' : ''}。`;
      log.appendLine(summary);
      if (failed) vscode.window.showWarningMessage(summary);
      else vscode.window.showInformationMessage(summary);
    });
  });
}

module.exports = { activate };
