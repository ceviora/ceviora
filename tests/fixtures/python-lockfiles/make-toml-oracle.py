#!/usr/bin/env python3
"""Makes toml-oracle.json: texts and what a reference TOML 1.0 reader (pip's vendored tomli) makes of them.

    python3 -I tests/fixtures/python-lockfiles/make-toml-oracle.py tests/fixtures/python-lockfiles/toml-oracle.json

The JSON is formatted with prettier afterwards; running this again gives the same data (cli-lockfile-toml.test.ts
reads it, and nothing in the tests runs Python). `expect` is what the CLI reader must do: accept (and read it as the
reference does), reject, or either (generated texts: only agreement is checked).
"""
import json, random, sys
import pip._vendor.tomli as tomli

def enc(o):
    return {"$unsupported": type(o).__name__}

def walk(o):
    if isinstance(o, float): return {"$unsupported": "float"}
    if isinstance(o, dict): return {k: walk(v) for k, v in o.items()}
    if isinstance(o, list): return [walk(v) for v in o]
    if isinstance(o, (bool, int, str)): return o
    return {"$unsupported": type(o).__name__}

def run(text):
    try:
        v = tomli.loads(text)
        return {"ok": walk(v)}
    except Exception as e:
        return {"error": True}

ACCEPT = {
 "table": "[a]\nb = 1\n",
 "dotted headers": "[a.b]\nc = 'x'\n[a.d]\ne = true\n",
 "aot last element": "[[p]]\nname = 'one'\n[p.source]\nregistry = 'r'\n[[p]]\nname = 'two'\n[p.source]\ngit = 'g'\n",
 "aot nested": "[[a.b]]\nx = 1\n[[a.b]]\nx = 2\n[a.b.c]\ny = 3\n",
 "comments and CRLF": "# top\r\na = 1 # trailing\r\n\r\n[t] # header comment\r\nb = 'x#y'\r\n",
 "quoted key with dot": "[d]\n\"zope.interface\" = \">=5\"\n\"\" = 1\n",
 "string escapes": 'a = "q\\" b\\\\ \\b \\t \\n \\f \\r \\u00e9 \\U0001F600"\n',
 "literal string": "a = 'C:\\path\\n \"q\"'\n",
 "integers": "a = 999999999999999\nb = +1\nc = -0\nd = 0\n",
 "booleans": "a = true\nb = false\n",
 "multi-line array": "a = [\n  1, # one\n  2,\n  # c\n  3,\n]\n",
 "array of inline tables": "a = [\n  { x = 1, y = 'a' },\n  { x = 2 },\n]\n",
 "empty containers": "a = []\nb = {}\nc = [[], {}]\n",
 "inline nested": "a = { b = { c = [1, 2], d = 'x' } }\n",
 "hash in string": "a = \"x # not a comment\"\nb = '[[package]]'\n",
 "header text in array": "a = [\"[[package]]\", \"[x]\"]\n",
 "proto keys": "[t]\n__proto__ = 1\nconstructor = 2\n[__proto__]\nx = 1\n",
 "header spaces": "[ a . b ]\nx = 1\n",
 "implicit then explicit": "[a.b.c]\nx = 1\n[a.b]\ny = 2\n[a]\nz = 3\n",
 "depth 16": "a = " + "["*16 + "]"*16 + "\n",
 "mixed array": "a = [1, 'a', true, [1], {x=1}]\n",
 "no trailing newline": "a = 1",
 "CRLF in a multi-line array": "a = [\r\n  1,\r\n  2,\r\n]\r\n",
 "empty": "",
 "blank lines only": "\n\n  \n# c\n",
 "unicode string": "a = 'こんにちは'\nb = \"é\"\n",
 "tab blanks": "a\t=\t1\t\n",
}
REJECT = {
 "duplicate key": "a = 1\na = 2\n",
 "duplicate key in table": "[t]\na = 1\na = 2\n",
 "table redefined": "[a]\nx = 1\n[a]\ny = 2\n",
 "table redefined implicit-then-twice": "[a.b]\n[a.b]\n",
 "append to inline table": "a = { b = 1 }\n[a.c]\nx = 1\n",
 "header below inline table": "[x]\na = { b = {} }\n[x.a.b]\n",
 "value then table": "a = 1\n[a]\nb = 1\n",
 "table then value": "[a.b]\nx = 1\n[c]\n[a]\nb = 2\n",
 "table then aot": "[a]\n[[a]]\n",
 "aot then table": "[[a]]\n[a]\n",
 "static array then aot": "a = [{x=1}]\n[[a]]\n",
 "static array then header": "a = [{x=1}]\n[a.b]\n",
 "multi-line basic": 'a = """x"""\n',
 "multi-line literal": "a = '''x'''\n",
 "dotted key": "a.b = 1\n",
 "dotted key in inline": "a = { b.c = 1 }\n",
 "float": "a = 1.5\n",
 "exponent": "a = 1e3\n",
 "inf": "a = inf\n",
 "nan": "a = nan\n",
 "date": "a = 1979-05-27\n",
 "datetime": "a = 1979-05-27T07:32:00Z\n",
 "time": "a = 07:32:00\n",
 "hex": "a = 0x10\n",
 "octal": "a = 0o7\n",
 "binary": "a = 0b1\n",
 "underscore int": "a = 1_000\n",
 "leading zero": "a = 01\n",
 "16 digit int": "a = 1234567890123456\n",
 "depth 17": "a = " + "["*17 + "]"*17 + "\n",
 "depth 17 inline": "a = " + "{b="*17 + "1" + "}"*17 + "\n",
 "unterminated string": 'a = "x\n',
 "unterminated literal": "a = 'x\n",
 "unterminated array": "a = [1, 2\n",
 "unterminated inline": "a = { b = 1\n",
 "inline across lines": "a = {\n b = 1 }\n",
 "inline with array across lines": "a = { b = [\n1] }\n",
 "inline trailing comma": "a = { b = 1, }\n",
 "inline comment": "a = { b = 1 # c\n}\n",
 "surrogate escape": 'a = "\\uD800"\n',
 "bad escape": 'a = "\\q"\n',
 "x escape": 'a = "\\x41"\n',
 "e escape": 'a = "\\e"\n',
 "short unicode escape": 'a = "\\u12"\n',
 "too big code point": 'a = "\\U00110000"\n',
 "NUL in string": 'a = "x\u0000y"\n',
 "control in string": 'a = "x\u0001y"\n',
 "DEL in comment": "# x\u007f\na = 1\n",
 "newline in string": 'a = "x\ny"\n',
 "lone CR": "a = 1\rb = 2\n",
 "CR in string": 'a = "x\ry"\n',
 "BOM": "\ufeffa = 1\n",
 "no value": "a =\n",
 "no equals": "a\n",
 "two on a line": "a = 1 b = 2\n",
 "junk after header": "[a] x\n",
 "junk after aot header": "[[a]] x\n",
 "split aot opener": "[ [a]]\n",
 "split aot closer": "[[a] ]\n",
 "empty header": "[]\n",
 "empty key part": "[a..b]\n",
 "literal key": "'a' = 1\n",
 "duplicate key in inline table": "a = { b = 1, b = 2 }\n",
 "CR in comment": "# a\rb = 1\n",
 "CR at end of file": "a = 1\r",
 "CR in array": "a = [1,\r2]\n",
 "CR in header": "[a\r]\n",
 "aot header closed by one bracket then text": "[[a]x\n",
 "aot header closed by one bracket": "[[a]\n",
 "double comma": "a = [1,,2]\n",
 "leading comma": "a = [,1]\n",
 "bare string": "a = abc\n",
 "bare key with space": "a b = 1\n",
 "unicode bare key": "é = 1\n",
 "header too deep": "[" + ".".join("a"*1 for _ in range(17)) + "]\n",
 "unquoted true-ish": "a = True\n",
 "plus without digits": "a = +\n",
}

def fragments():
    keys = ["a", "b", "c", "x-y", "\"q.r\"", "package", "__proto__"]
    vals = ["1", "'s'", "\"t\"", "true", "[]", "[1,2]", "{}", "{x=1}", "[\n1,\n]", "1.5", "0x1", "\"\"\"m\"\"\"", "[[]]", "-3", "x", "1979-01-01"]
    heads = ["[a]", "[a.b]", "[[p]]", "[p.q]", "[b]", "[[a]]", "[a.b.c]", "[ a ]", "[[p.r]]"]
    return keys, vals, heads

def fuzz(seed, count):
    rnd = random.Random(seed)
    keys, vals, heads = fragments()
    out = []
    seen = set()
    while len(out) < count:
        lines = []
        for _ in range(rnd.randint(1, 7)):
            if rnd.random() < 0.35:
                lines.append(rnd.choice(heads) + rnd.choice(["", " # c", ""]))
            else:
                lines.append(f"{rnd.choice(keys)} = {rnd.choice(vals)}" + rnd.choice(["", "", " # n"]))
        text = "\n".join(lines) + rnd.choice(["\n", "", "\r\n"])
        if text in seen: continue
        seen.add(text)
        out.append(text)
    return out

cases = []
for label, text in ACCEPT.items():
    cases.append({"label": label, "text": text, "expect": "accept", "tomli": run(text)})
for label, text in REJECT.items():
    cases.append({"label": label, "text": text, "expect": "reject", "tomli": run(text)})
for n, text in enumerate(fuzz(20261207, 700)):
    cases.append({"label": f"fuzz {n}", "text": text, "expect": "either", "tomli": run(text)})

# sanity of the oracle itself: every ACCEPT is valid TOML for tomli
for c in cases:
    if c["expect"] == "accept" and "ok" not in c["tomli"]:
        print("ORACLE REJECTS an ACCEPT case:", c["label"], file=sys.stderr); sys.exit(1)
json.dump(cases, open(sys.argv[1], "w"), ensure_ascii=True, indent=None, separators=(",", ":"))
print(len(cases), "cases;", sum(1 for c in cases if c["expect"]=="either" and "ok" in c["tomli"]), "fuzz valid;", sum(1 for c in cases if c["expect"]=="reject" and "ok" in c["tomli"]), "reject-but-tomli-ok")
