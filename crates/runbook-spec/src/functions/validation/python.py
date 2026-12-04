import ast
import io
import json
import sys
import tokenize

release = ".".join(map(str, sys.version_info[:3]))
result = {"release": release}
try:
    source = sys.stdin.buffer.read()
    encoding, _ = tokenize.detect_encoding(io.BytesIO(source).readline)
    if encoding not in ("utf-8", "utf-8-sig"):
        raise SyntaxError("Function source must declare UTF-8 encoding", ("<function>", 1, 1, ""))
    compile(source, "<function>", "exec", dont_inherit=True)
    if sys.argv[1] == "docstring":
        tree = ast.parse(source, filename="<function>")
        docstring = ast.get_docstring(tree, clean=False)
        if docstring is not None:
            result["docstring"] = {
                "text": docstring,
                "line": tree.body[0].value.lineno,
            }
except SyntaxError as error:
    result["error"] = {
        "message": error.msg[:512],
        "line": error.lineno or 1,
        "column": max(1, error.offset or 1),
    }

print(json.dumps(result))
