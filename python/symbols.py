"""Static definition lookup for MicroPython source open in VS Code."""

import ast
import io
import tokenize


def children_in_scope(node):
    """Yield declarations in this lexical scope, including those in branches."""
    for child in ast.iter_child_nodes(node):
        yield child
        if not isinstance(child, SCOPES + (ast.Lambda,)):
            yield from children_in_scope(child)


FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
SCOPES = (ast.Module, ast.ClassDef, *FUNCTIONS)


def span(node):
    return (node.lineno, node.col_offset), (node.end_lineno, node.end_col_offset)


class Source:
    def __init__(self, text):
        self.lines = text.split("\n")
        self.tree = ast.parse(text)
        self.tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))

    def byte_position(self, position):
        line, column = position
        return line, len(self.lines[line - 1][:column].encode("utf-8"))

    def token_position(self, token):
        line, column = token.start
        return [line - 1, len(self.lines[line - 1][:column].encode("utf-16-le")) // 2]

    def at(self, node, name):
        start, end = span(node)
        for token in self.tokens:
            if token.string == name and start <= self.byte_position(token.start) < end:
                return {"location": self.token_position(token)}
        return None

    def lookup(self, scopes, name, members=()):
        for scope in reversed(scopes):
            result = self.in_scope(scope, name, members)
            if result:
                return result
        return None

    def in_scope(self, scope, name, members):
        # Function arguments are declarations within the function.
        if isinstance(scope, FUNCTIONS) and not members:
            for node in ast.iter_child_nodes(scope.args):
                if isinstance(node, ast.arg) and node.arg == name:
                    return self.at(node, name)

        for node in children_in_scope(scope):
            if isinstance(node, ast.ClassDef) and node.name == name:
                return self.in_scope(node, members[0], members[1:]) if members else self.at(node, name)
            if isinstance(node, FUNCTIONS) and node.name == name and not members:
                return self.at(node, name)
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    bound = alias.asname or alias.name.split(".")[0]
                    if bound != name:
                        continue
                    if isinstance(node, ast.Import):
                        components = alias.name.split(".")
                        if not alias.asname and len(components) > 1:
                            tail = components[1:]
                            if list(members[:len(tail)]) == tail:
                                return remote(alias.name, 0, members[len(tail):])
                            return remote(name, 0, members)
                        return remote(alias.name, 0, members)
                    return remote(node.module or "", node.level, (alias.name, *members))
            if isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for target in targets:
                    if isinstance(target, ast.Name) and target.id == name:
                        if not members:
                            return self.at(target, name)
                        if isinstance(node.value, ast.Call):
                            constructor = qualified(node.value.func)
                            if constructor and constructor[0] != name:
                                # Return the inferred constructor to the caller, who has
                                # access to the enclosing scopes as well as this scope.
                                return {"constructor": [*constructor, *members]}
        return None

    def query(self, position):
        row, utf16 = position
        line = self.lines[row]
        column = len(line.encode("utf-16-le")[:utf16 * 2].decode("utf-16-le", errors="ignore"))
        cursor = self.byte_position((row + 1, column))

        def contains(node):
            start, end = span(node)
            return start <= cursor <= end

        def focused(node):
            for child in ast.iter_child_nodes(node):
                if hasattr(child, "lineno") and contains(child):
                    yield child
                    yield from focused(child)

        nodes = list(focused(self.tree))
        scopes = [self.tree, *(node for node in nodes if isinstance(node, SCOPES))]
        token = next((token for token in self.tokens
                      if token.type == tokenize.NAME and token.start <= (row + 1, column) < token.end), None)
        if token is None:
            return None
        for node in nodes:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                return self.import_target(node, token)

        target = next((node for node in reversed(nodes)
                       if (isinstance(node, ast.Name) and node.id == token.string)
                       or (isinstance(node, ast.Attribute) and node.attr == token.string
                           and span(node)[1] == self.byte_position(token.end))), None)
        names = qualified(target)
        if not names:
            return None
        name, *members = names
        cls = next((scope for scope in reversed(scopes) if isinstance(scope, ast.ClassDef)), None)
        if members and cls and name in ("self", "cls"):
            return self.in_scope(cls, members[0], members[1:])
        return self.resolve(scopes, name, members)

    def resolve(self, scopes, name, members):
        seen = set()
        while name not in seen:
            seen.add(name)
            result = self.lookup(scopes, name, members)
            if not result or "constructor" not in result:
                return result
            name, *members = result["constructor"]
        return None

    def import_target(self, node, token):
        position = self.byte_position(token.start)
        for alias in node.names:
            start, end = span(alias)
            if start <= position < end:
                if isinstance(node, ast.Import):
                    return remote(alias.name, 0, ())
                return remote(node.module or "", node.level, (alias.name,))
        if isinstance(node, ast.ImportFrom) and node.module and token.string in node.module.split("."):
            return remote(node.module, node.level, ())
        return None


def qualified(node):
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Attribute):
        parent = qualified(node.value)
        if parent:
            return [*parent, node.attr]
    return None


def remote(module, level, members):
    return {"module": module, "level": level, "members": list(members)}


def find_definition(source, position=None, members=None):
    try:
        parsed = Source(source)
    except (SyntaxError, tokenize.TokenError, ValueError):
        return None
    if members:
        return parsed.resolve([parsed.tree], members[0], members[1:])
    if position is not None:
        return parsed.query(position)
    return None
