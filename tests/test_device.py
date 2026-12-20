import contextlib
import io
from pathlib import Path
import tempfile
import types
import sys

from mpremote.transport import Transport, TransportExecError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import device


class VirtualBoard(Transport):
    def __init__(self, root, board_id="aabb"):
        self.root = root
        self.fail_replace = False
        self.globals = {
            "open": lambda path, *args: self.path(path).open(*args),
            "machine": types.SimpleNamespace(unique_id=lambda: bytes.fromhex(board_id)),
            "os": types.SimpleNamespace(
                stat=lambda path: self.path(path).stat(),
                ilistdir=lambda path: [
                    (f.name, f.stat().st_mode, 0, f.stat().st_size)
                    for f in self.path(path).iterdir()
                ],
                mkdir=lambda path: self.path(path).mkdir(),
                rmdir=lambda path: self.path(path).rmdir(),
                remove=lambda path: self.path(path).unlink(),
                rename=self.rename,
            ),
        }

        def virtual_import(name, *args):
            aliases = {"machine": self.globals["machine"], "os": self.globals["os"]}
            if name == "ubinascii":
                return __import__("binascii")
            return aliases[name] if name in aliases else __import__(name)

        self.globals["__builtins__"] = dict(vars(__import__("builtins")), __import__=virtual_import)

        def sandbox_exec(code, namespace):
            namespace["__builtins__"] = self.globals["__builtins__"]
            exec(code, namespace)

        self.globals["exec"] = sandbox_exec

    def path(self, path):
        return self.root / path.lstrip("/")

    def rename(self, src, dst):
        if self.fail_replace:
            raise OSError(28, "disk full")
        self.path(src).replace(self.path(dst))

    def exec(self, command, data_consumer=None):
        buffer = io.StringIO()
        try:
            with contextlib.redirect_stdout(buffer):
                exec(command, self.globals)
        except OSError as error:
            raise TransportExecError(b"", f"OSError: {error.errno}") from error
        value = buffer.getvalue().encode()
        if data_consumer:
            data_consumer(value)
        return value

    def eval(self, expression, parse=True):
        return eval(expression, self.globals)


with tempfile.TemporaryDirectory() as td:
    board = VirtualBoard(Path(td))

    def do(action, path="/", **kwargs):
        return device.device_request(board, dict(action=action, path=path, boardId="aabb", **kwargs))

    assert do("probe") == "aabb"
    do("mkdir", "/测试")
    do("mkdir", "/测试/sub")
    path = "/测试/sub/代码.py"
    def write(data, overwrite):
        do("write", path, data=device.base64.b64encode(data).decode(), create=True, overwrite=overwrite)

    expected = "print('你好')\r\n".encode() * 100
    write(expected, False)
    assert device.base64.b64decode(do("read", path)) == expected
    assert do("stat", path)["size"] == len(expected)
    assert do("list", "/测试/sub")[0][0] == "代码.py"
    try:
        write(b"overwrite", False)
        raise AssertionError("create overwrote existing file")
    except FileExistsError:
        pass
    board.fail_replace = True
    try:
        write(b"overwrite", True)
        raise AssertionError("failed write reported success")
    except OSError as error:
        assert error.errno == 28
    assert device.base64.b64decode(do("read", path)) == expected
    assert len(do("list", "/测试/sub")) == 1
    board.fail_replace = False
    class CancelAfterChunk:
        enabled = True
        cancelled = types.SimpleNamespace(is_set=lambda: True)
        def check(self):
            if self.reported:
                raise OSError(device.errno.ECANCELED, "cancelled")
        def report(self, completed):
            self.reported = True
        reported = False

    original_operation = device.Operation
    device.Operation = lambda request: CancelAfterChunk()
    try:
        write(b"x" * 2048, True)
        raise AssertionError("cancelled write reported success")
    except OSError as error:
        assert error.errno == device.errno.ECANCELED
    finally:
        device.Operation = original_operation
    assert device.base64.b64decode(do("read", path)) == expected
    assert len(do("list", "/测试/sub")) == 1
    board.fail_replace = False
    write(b"overwritten", True)
    assert device.base64.b64decode(do("read", path)) == b"overwritten"
    do("rename", path, target="/测试/sub/renamed.py", overwrite=False)
    assert do("list", "/测试/sub")[0][0] == "renamed.py"
    try:
        device.device_request(board, dict(action="delete", boardId="ccdd", path="/测试", recursive=True))
        raise AssertionError("different board accepted delete")
    except OSError as error:
        assert error.errno == device.errno.ENODEV
    do("delete", "/测试", recursive=True)
    assert do("list") == []
    print("PASS: port identity, nested paths, UTF-8 and binary-safe reads, create, overwrite, failed save, rename and recursive delete")
