"""One serialized filesystem request using mpremote's serial transport."""

import base64
import errno
import json
import os
import sys
import threading
import uuid
import time

from mpremote.transport import TransportError
from mpremote.transport_serial import SerialTransport
from serial.tools.list_ports import comports
from symbols import find_definition


def setup_board(board):
    # Use an isolated namespace in the raw REPL. Preserve the user's globals.
    source = """
import os
import machine
import ubinascii

def remove_tree(path):
    for entry in list(os.ilistdir(path)):
        name, mode = entry[:2]
        if name in ('.', '..'):
            continue
        child = path + '/' + name
        if mode & 0xf000 == 0x4000:
            remove_tree(child)
        else:
            os.remove(child)
    os.rmdir(path)

def request(op, *args):
    try:
        if op == 'id':
            result = ubinascii.hexlify(machine.unique_id()).decode()
        elif op == 'replace':
            os.rename(*args)
            result = None
        elif op == 'remove_tree':
            remove_tree(*args)
            result = None
        else:
            raise ValueError(op)
        return True, result
    except OSError as exc:
        return False, exc.args[0]
"""
    board.exec("__esp32_vscode = {}\nexec(" + repr(source) + ", __esp32_vscode)")


def board_request(board, action, *args):
    arguments = ", ".join(repr(item) for item in (action, *args))
    success, result = board.eval("__esp32_vscode['request'](" + arguments + ")")
    if not success:
        raise OSError(result, errno.errorcode.get(result, "MicroPython filesystem error"))
    return result


def stat_or_missing(board, path):
    try:
        return board.fs_stat(path)
    except OSError as error:
        if error.errno != errno.ENOENT:
            raise
        return None


class Operation:
    def __init__(self, request):
        self.cancelled = threading.Event()
        self.last_report = 0
        self.enabled = request.get("cancellable", False)
        if self.enabled:
            def listen():
                if request["_pending_input"] or os.read(sys.stdin.fileno(), 1):
                    self.cancelled.set()
            threading.Thread(target=listen, daemon=True).start()

    def check(self):
        if self.cancelled.is_set():
            raise OSError(errno.ECANCELED, "操作已取消")

    def report(self, completed):
        if self.enabled and time.monotonic() - self.last_report >= 0.15:
            print("ESP32_PROGRESS " + str(completed), flush=True)
            self.last_report = time.monotonic()


def delete_tree(board, path, operation):
    operation.check()
    for entry in board.fs_listdir(path):
        if entry.name in (".", ".."):
            continue
        operation.check()
        child = path + "/" + entry.name
        if entry.st_mode & 0xf000 == 0x4000:
            delete_tree(board, child, operation)
        else:
            board.fs_rmfile(child)
    operation.check()
    board.fs_rmdir(path)


def write_file(board, request):
    operation = Operation(request)
    operation.check()
    path = request["path"]
    current = stat_or_missing(board, path)
    if current is None and not request["create"]:
        raise FileNotFoundError(errno.ENOENT, path)
    if current is not None:
        if current.st_mode & 0xf000 == 0x4000:
            raise IsADirectoryError(errno.EISDIR, path)
        if not request["overwrite"]:
            raise FileExistsError(errno.EEXIST, path)

    data = base64.b64decode(request["data"], validate=True)
    parent = path.rsplit("/", 1)[0]
    temporary = parent + "/.esp32-vscode-" + uuid.uuid4().hex
    # Keep the previous file intact during transfer. On the ESP32's default
    # LittleFS, renaming within the same directory replaces it atomically.
    try:
        def progress(completed, total):
            operation.report(completed)
            operation.check()
        board.fs_writefile(temporary, data, chunk_size=1024,
                           progress_callback=progress if operation.enabled else None)
        operation.check()
        if board.fs_stat(temporary).st_size != len(data):
            raise OSError(errno.EIO, "Incomplete write to the device")
        operation.check()
        board_request(board, "replace", temporary, path)
    finally:
        if operation.cancelled.is_set():
            try:
                board.exec("f.close()")
            except (OSError, TransportError):
                pass
        try:
            board.fs_rmfile(temporary)
        except (OSError, TransportError):
            pass


def terminal_input(board, pending_input, ended, interrupted=None):
    def forward():
        try:
            data = pending_input
            while data or (data := os.read(sys.stdin.fileno(), 4096)):
                if interrupted is not None and b"\x03" in data:
                    interrupted.set()
                board.serial.write(data)
                data = b""
        except OSError:
            pass
        finally:
            ended.set()

    threading.Thread(target=forward, daemon=True).start()


def serial_console(board, pending_input):
    # Bound the read so closing the terminal releases the port even on silence.
    ended = threading.Event()
    terminal_input(board, pending_input, ended)
    while not ended.is_set():
        data = board.serial.read(min(board.serial.in_waiting + 1, 4096))
        if data:
            sys.stderr.buffer.write(data)
            sys.stderr.buffer.flush()
    return "closed"


def read_file(board, path, operation):
    # Stream hex chunks in a single REPL call. This preserves binary bytes
    # and avoids a serial round trip for each chunk of a large asset.
    output = bytearray()
    interrupted = False

    def consume(data):
        nonlocal interrupted
        if operation.cancelled.is_set() and not interrupted and data != b"\x04":
            board.serial.write(b"\x03")
            interrupted = True
        output.extend(data.replace(b"\x04", b""))
        if operation.enabled and data.endswith(b"\n"):
            operation.report(len(output) * 1024 // 2050)

    source = (
        "with open(" + repr(path) + ", 'rb') as __esp32_f:\n"
        " while True:\n"
        "  __esp32_chunk = __esp32_f.read(1024)\n"
        "  if not __esp32_chunk: break\n"
        "  print(__import__('ubinascii').hexlify(__esp32_chunk).decode())"
    )
    # A read through the standard transport provides the normal errno for
    # missing files and rejects directories before streaming.
    stat = board.fs_stat(path)
    if stat.st_mode & 0xf000 == 0x4000:
        raise IsADirectoryError(errno.EISDIR, path)
    operation.check()
    try:
        board.exec(source, data_consumer=consume)
    except TransportError:
        operation.check()
        raise
    operation.check()
    return base64.b64encode(bytes.fromhex(output.decode("ascii"))).decode("ascii")


def run_file(board, path, pending_input):
    # Let the script use its on-device filename, existing /lib and boot.py state.
    # Compile from a file when the firmware supports it, including MicroPython
    # builds where compile() is disabled but exec() accepts source bytes.
    source = """
def __esp32_vscode_run(path):
    import sys
    parent = path.rsplit('/', 1)[0] or '/'
    added = parent not in sys.path
    if added:
        sys.path.insert(0, parent)
    try:
        with open(path, 'rb') as script:
            source = script.read()
        namespace = {'__name__': '__main__', '__file__': path}
        try:
            compiler = compile
        except NameError:
            exec(source, namespace)
        else:
            exec(compiler(source, path, 'exec'), namespace)
    finally:
        if added and parent in sys.path:
            sys.path.remove(parent)
"""
    board.exec(source)
    stopped = threading.Event()
    def stream(data):
        # mpremote calls the consumer for every received byte, including EOF.
        if data != b"\x04":
            sys.stderr.buffer.write(data)
            if data == b"\n":
                sys.stderr.buffer.flush()

    board.exec_raw_no_follow("__esp32_vscode_run(" + repr(path) + ")")
    terminal_input(board, pending_input, threading.Event(), stopped)
    _, errors = board.follow(timeout=None, data_consumer=stream)
    sys.stderr.buffer.flush()
    if stopped.is_set():
        return "stopped"
    if errors:
        sys.stderr.buffer.write(errors + b"\n")
        sys.stderr.buffer.flush()
        raise TransportError("程序运行出错，详见上方设备输出。")
    return "finished"


def device_request(board, request):
    action = request["action"]
    setup_board(board)
    if action == "probe":
        return board_request(board, "id")
    if board_request(board, "id") != request["boardId"]:
        raise OSError(errno.ENODEV, "The serial port now belongs to a different device")
    path = request["path"]
    if action == "boot":
        board.exec_raw_no_follow("import machine\nmachine.reset()")
        board.in_raw_repl = False
        return serial_console(board, request["_pending_input"])
    if action == "run":
        return run_file(board, path, request["_pending_input"])
    if action == "list":
        return [[entry.name, entry.st_mode] for entry in board.fs_listdir(path)]
    if action == "stat":
        stat = board.fs_stat(path)
        # MicroPython ports may use either the 1970 or 2000 epoch.
        epoch = board.eval("__import__('time').gmtime(0)[0]")
        mtime = stat.st_mtime + (946684800 if epoch == 2000 else 0) if stat.st_mtime else 0
        return {"mode": stat.st_mode, "size": stat.st_size, "mtime": mtime * 1000}
    if action == "read":
        return read_file(board, path, Operation(request))
    if path == "/":
        raise OSError(errno.EPERM, "Cannot modify the root directory")
    if action == "write":
        write_file(board, request)
    elif action == "mkdir":
        board.fs_mkdir(path)
    elif action == "delete":
        operation = Operation(request)
        operation.check()
        if board.fs_stat(path).st_mode & 0xf000 == 0x4000:
            if request["recursive"]:
                if operation.enabled:
                    delete_tree(board, path, operation)
                else:
                    board_request(board, "remove_tree", path)
            else:
                board.fs_rmdir(path)
        else:
            board.fs_rmfile(path)
    elif action == "rename":
        target = request["target"]
        if target == "/":
            raise OSError(errno.EPERM, "Cannot replace the root directory")
        if not request["overwrite"] and stat_or_missing(board, target) is not None:
            raise FileExistsError(errno.EEXIST, target)
        board_request(board, "replace", path, target)
    else:
        raise ValueError(action)
    return None


def execute(request):
    action = request["action"]
    if action == "definition":
        return find_definition(request["source"], request.get("position"), request.get("members"))
    if action == "ports":
        return [{"port": p.device, "name": p.description} for p in sorted(comports())]

    board = SerialTransport(request["port"])
    # Short reads let mpremote enforce its REPL timeouts.
    board.serial.timeout = 0.2
    board.serial.write_timeout = 5
    try:
        if action == "console":
            return serial_console(board, request["_pending_input"])
        board.enter_raw_repl(soft_reset=False)
        return device_request(board, request)
    finally:
        if board.in_raw_repl:
            try:
                board.exec("globals().pop('__esp32_vscode', None)\n"
                           "globals().pop('__esp32_vscode_run', None)\n"
                           "globals().pop('__esp32_f', None)\n"
                           "globals().pop('__esp32_chunk', None)")
            except (OSError, TransportError):
                pass
            try:
                board.exit_raw_repl()
            except (OSError, TransportError):
                pass
        try:
            board.close()
        except OSError:
            pass


def main():
    try:
        chunks = []
        while chunk := os.read(sys.stdin.fileno(), 65536):
            line, separator, rest = chunk.partition(b"\n")
            chunks.append(line)
            if separator:
                break
        else:
            rest = b""
        request = json.loads(b"".join(chunks))
        request["_pending_input"] = rest
        reply = {"value": execute(request)}
    except OSError as error:
        reply = {"error": str(error), "code": errno.errorcode.get(error.errno, "EIO")}
    except (TransportError, ValueError) as error:
        reply = {"error": str(error).strip(), "code": "EIO"}
    # Raw REPL diagnostics can print to stdout before this result.
    print("ESP32_VSCODE_RESULT " + json.dumps(reply, ensure_ascii=True))


if __name__ == "__main__":
    main()
