# ESP32 MicroPython Files

通过 USB 串口在 VS Code 侧栏浏览 ESP32 上的 MicroPython 文件。点击文件后可以直接编辑，按 `Ctrl+S`（macOS 上为 `⌘S`）保存到开发板。VS Code 会对 `.py` 文件应用 Python 语法高亮。

## 环境要求

- VS Code 桌面版 1.85 或更高版本。
- 已刷入 MicroPython 固件的 ESP32、USB 数据线及对应的串口驱动。
- 本地 Python 环境和 `mpremote`。本项目使用 Python 3.12 和 `mpremote 1.29.0` 测试。

## 安装与连接

1. 在 VS Code 扩展视图右上角点击 **⋯ → 从 VSIX 安装…**，选择扩展安装包。如果手中只有源码，可按下方的[开发与打包](#开发与打包)步骤生成安装包。
2. 用支持数据传输的 USB 线连接已经刷入 MicroPython 的 ESP32。
3. 在 VS Code 中打开 MicroPython 项目文件夹，按下方说明配置 Python 并安装依赖。
4. 点击左侧 **ESP32 MicroPython** 图标，选择 **连接 ESP32** 和相应串口。可用串口的列表会显示 USB 串口芯片名称。

## 选择项目的 Python 环境

在项目的 `.vscode/settings.json` 中加入以下设置。Windows 的项目内虚拟环境示例：

```json
{
  "esp32MicroPython.pythonPath": "${workspaceFolder}/.venv/Scripts/python.exe"
}
```

macOS 或 Linux 可以使用 `${workspaceFolder}/.venv/bin/python`。也可以填写解释器的绝对路径，或填写相对于项目根目录的路径。多根工作区会使用当前编辑器所属项目的设置，或提示选择项目。缺省值为 `PATH` 上的 `python`。连接时会读取设置，修改后请断开并重新连接。

用选定解释器安装依赖。以 Windows 的项目内 `.venv` 为例：

```powershell
.\.venv\Scripts\python.exe -m pip install mpremote==1.29.0
```

扩展直接启动选定的解释器，无需激活虚拟环境。工作区需要处于 VS Code 的信任模式，才能执行项目指定的解释器。

## 文件操作

- 点击文件打开编辑器。保存成功后内容会写入 ESP32。
- 右键 **设备根目录 /** 或其他文件夹，可在该目录新建文件或文件夹。视图顶部的两个新建按钮始终在设备根目录创建。
- 使用 Ctrl 或 Shift 多选文件和文件夹，右键选择 **删除**，也可以在设备树获得焦点时按 **Delete**。确认后在设备上永久删除，文件夹内的内容一并删除。
- 用 **刷新设备文件** 重新读取目录。用 **断开 ESP32** 清除当前连接，之后可重新选串口。

- 右键设备根目录或子目录，选择 **上传文件…** 可多选本地文件，选择 **上传文件夹…** 可上传整个目录。也可以从本地文件管理器或 VS Code 文件资源管理器拖入多个文件和文件夹。拖到视图空白处会上传到设备根目录。
- 在设备文件树使用 Ctrl 或 Shift 选中多个条目，拖到侧栏的 **拖到这里下载到本地**，然后选择本地目录。也可以右键下载所选条目。扩展会保留目录结构和图片等二进制内容。
- 右键单个 UTF-8 文本文件，可以选择 **复制设备文件内容**，将设备上已保存的内容复制到剪贴板。
- 上传和下载会显示整体百分比、当前文件和操作。批量删除会显示已处理比例和当前顶层条目。可通过通知上的 **取消** 终止，已完成的操作会保留。同名文件可以覆盖或跳过。

设备文件操作使用 MicroPython Raw REPL，可能中断板上前台程序。文件保存先上传同目录的临时文件，完整传输后再替换原文件。

## 运行与跳转

- 打开板上的 `.py` 文件，点击编辑器右上角的 **在 ESP32 上运行**，也可以从设备文件树右键运行。设备根目录的 `main.py` 会触发整板重启，按正常上电顺序执行 `boot.py` 和 `main.py`。其他 `.py` 文件可直接运行。相关的未保存文件会先保存。
- 在符号上按 `F12` 或 `Ctrl+点击`（macOS 为 `⌘+点击`）跳转到定义。支持当前文件的常见函数、类和变量，并从当前目录、设备根目录和 `/lib` 中查找导入的 `.py` 源码。跳转基于静态分析，依赖设备上存在对应源码。固件内置模块、只有 `.mpy` 字节码的模块和动态生成的成员通常无法跳转。

## 串口终端

点击侧栏的 **连接串口终端**，终端面板会显示 **ESP32 串口**。运行输出、板上异常和启动日志都会在这里显示。点击终端后可以输入 MicroPython 命令。按 Enter 可查看 REPL 提示符，按 Ctrl+C 可中断正在执行的 Python 代码。

终端打开串口时独占连接。要上传、下载或编辑设备文件，先点击 **停止程序或释放串口** 或关闭终端。终端释放串口后，仍可查看已显示的内容。遇到串口打不开时，关闭占用端口的其他串口工具后重试。

## 开发与打包

使用 Node.js 22 或更高版本、npm 和 Python 3.12。在仓库根目录创建并激活虚拟环境。Windows PowerShell 示例

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

macOS 或 Linux 可执行 `python3 -m venv .venv` 和 `source .venv/bin/activate`。激活后运行以下命令

```sh
python -m pip install -r requirements.txt
npm ci
npm test
npm run package
```

`npm test` 运行模拟文件系统、定义跳转和传输测试，无需连接开发板。`npm run package` 在仓库根目录生成 `.vsix`。用 VS Code 打开仓库后，按 F5 可启动扩展开发宿主。

如需真机测试，先关闭占用串口的工具，执行 `python tests/test_features.py --hardware COM5`，将 `COM5` 换成实际串口。测试会中断设备前台程序，创建临时目录，验证文件读写、程序运行和交互终端，最后清理测试目录。

| 路径 | 内容 |
| --- | --- |
| `src/` | VS Code 扩展入口、文件树、传输、终端和定义跳转 |
| `python/` | 基于 mpremote 的设备通信和 Python 静态分析 |
| `resources/` | 活动栏图标 |
| `tests/` | 离线测试及可选的真机测试 |
| `package.json` | 扩展清单、命令、菜单和 npm 脚本 |
