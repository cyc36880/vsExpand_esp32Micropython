import base64
import json
import argparse
from pathlib import Path
import subprocess
import sys
import threading
import time
import uuid

source_dir = Path(__file__).resolve().parents[1] / "python"
sys.path.insert(0, str(source_dir))
from symbols import find_definition


def lookup(text, row, name):
    lines = text.splitlines()
    char = lines[row].rindex(name)
    return find_definition(text, (row, len(lines[row][:char].encode("utf-16-le")) // 2))


main = """import touch as touch_mod
from xpt2046 import Touch as Panel
limit = 8
def changed(limit):
    return limit
def calibrate():
    return touch_mod.calibrate()
tp = Panel()
tp.poll()
calibrate()
"""
assert lookup(main, 4, "limit") == {"location": [3, 12]}
assert lookup(main, 6, "calibrate") == {"module": "touch", "level": 0, "members": ["calibrate"]}
assert lookup(main, 8, "poll") == {"module": "xpt2046", "level": 0, "members": ["Touch", "poll"]}
assert lookup(main, 9, "calibrate") == {"location": [5, 4]}
assert lookup(main, 1, "xpt2046") == {"module": "xpt2046", "level": 0, "members": []}
assert lookup(main, 1, "Panel") == {"module": "xpt2046", "level": 0, "members": ["Touch"]}
assert find_definition("class Touch:\n    def poll(self): pass\n", members=["Touch", "poll"]) == {"location": [1, 8]}
assert lookup('value = 3\n"😀"; print(value)\n', 1, "value") == {"location": [0, 0]}
assert lookup('from . import helpers\nhelpers.go()\n', 1, 'go') == {"module": "", "level": 1, "members": ["helpers", "go"]}
assert find_definition("def (", [0, 1]) is None
print("PASS: definitions, local scopes, module imports, class instances, relative imports, Unicode")


def launch(payload, hold=False):
    child = subprocess.Popen([sys.executable, "-B", str(source_dir / "device.py")],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    child.stdin.write(json.dumps(payload).encode() + b"\n")
    child.stdin.flush()
    if not hold:
        return read_reply(*child.communicate(timeout=25))
    return child


def read_reply(stdout, stderr):
    lines = stdout.decode().splitlines()
    marker = "ESP32_VSCODE_RESULT "
    reply = json.loads(next(x[len(marker):] for x in lines if x.startswith(marker)))
    return reply, stderr.decode(errors="replace")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--hardware", metavar="PORT", help="Run optional tests on a connected ESP32")
    parser.add_argument("--boot-marker", help="Optionally reboot and wait for this serial output")
    options = parser.parse_args()
    if not options.hardware:
        sys.exit(0)
    port = options.hardware
    probe, _ = launch(dict(action="probe", port=port))
    assert "value" in probe, probe
    board = dict(port=port, boardId=probe["value"])
    folder = "/esp32vscode_test_" + uuid.uuid4().hex[:8]
    made, _ = launch(dict(action="mkdir", path=folder, **board))
    assert "value" in made, made
    try:
        test_path = folder + "/check.py"
        def upload(text):
            w, _ = launch(dict(action="write", path=test_path, create=True, overwrite=True,
                               data=base64.b64encode(text.encode() if isinstance(text, str) else text).decode(), **board))
            assert "value" in w, w

        binary = bytes(range(256)) * 48
        upload(binary)
        result, _ = launch(dict(action="read", path=test_path, **board))
        assert base64.b64decode(result["value"]) == binary
        upload("print('VS Code run test', __file__)\n")
        result, output = launch(dict(action="run", path=test_path, **board))
        assert result == {"value": "finished"} and "VS Code run test " + test_path in output, (result, output)
        upload("raise ValueError('VS Code error test')\n")
        result, output = launch(dict(action="run", path=test_path, **board))
        assert "error" in result and "ValueError: VS Code error test" in output, (result, output)
        upload("import time\nprint('VS Code stop test')\nwhile True:\n    time.sleep_ms(20)\n")
        child = launch(dict(action="run", path=test_path, **board), hold=True)
        try:
            assert child.stderr.readline().startswith(b"VS Code stop test")
            child.stdin.write(b"\x03")
            child.stdin.flush()
            time.sleep(0.4)
            if child.poll() is None:
                child.stdin.write(b"\x03")
                child.stdin.flush()
            try:
                result, _ = read_reply(*child.communicate(timeout=10))
            except subprocess.TimeoutExpired:
                child.kill()
                print(child.communicate(), flush=True)
                raise
            assert result == {"value": "stopped"}, result
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
        print("PASS: physical ESP32 execution, stdout, traceback and Ctrl-C stop")
    finally:
        erased, _ = launch(dict(action="delete", path=folder, recursive=True, **board))
        assert "value" in erased, (folder, erased)

    def check_session(action, command, expected):
        child = launch(dict(action=action, path="/", **board), hold=True)
        data = bytearray()
        hit = threading.Event()
        def read():
            while byte := child.stderr.read(1):
                data.extend(byte)
                if expected in data:
                    hit.set()
        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        try:
            if command:
                time.sleep(0.75)
                child.stdin.write(command)
                child.stdin.flush()
            assert hit.wait(12), data.decode(errors="replace")
            child.stdin.close()
            child.wait(timeout=5)
            assert b'"value": "closed"' in child.stdout.read()
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            reader.join(timeout=1)
        return data.decode(errors="replace")

    check_session("console", b"\x03\rprint(734219 * 3)\r", b"2202657")
    print("PASS: physical ESP32 binary transfer and interactive serial console")
    if options.boot_marker:
        print(check_session("boot", None, options.boot_marker.encode()))
