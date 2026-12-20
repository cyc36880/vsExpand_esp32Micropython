const vscode = require('vscode');

class SerialTerminal {
  constructor(onInput, onClose) {
    this.write = new vscode.EventEmitter();
    let opened = false;
    let pending = '';
    this.terminal = vscode.window.createTerminal({
      name: 'ESP32 串口',
      pty: {
        onDidWrite: this.write.event,
        open: () => {
          opened = true;
          this.write.fire(pending);
          pending = '';
        },
        close: () => {
          this.closed = true;
          onClose(this);
          this.write.dispose();
        },
        handleInput: input => onInput(input)
      }
    });
    let lastCR = false;
    this.append = text => {
      // Preserve CRLF already sent by the device, even across chunks.
      const display = (lastCR ? '\r' + text : text).replace(/(?<!\r)\n/g, '\r\n');
      const normalized = lastCR ? display.slice(1) : display;
      lastCR = normalized.endsWith('\r');
      if (opened) this.write.fire(normalized);
      else pending += normalized;
    };
  }

  appendLine(text) {
    this.append(text + '\r\n');
  }

  show() {
    this.terminal.show(true);
  }

  dispose() {
    this.terminal.dispose();
  }
}

module.exports = { SerialTerminal };
