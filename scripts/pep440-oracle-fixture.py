#!/usr/bin/env python3
"""
Builds tests/fixtures/supply-chain/pep440-oracle.json with the `packaging` that ships inside pip
(pip._vendor.packaging). No download. Run from the repository root:

  pnpm fixture:pep440

The version strings are written by hand (the PEP 440 examples and our own); none comes from OSV data.
"valid" is each string's canonical form; "order" is the valid strings sorted by the public version (local dropped),
grouped so that equal public versions share a group; "orderFull" is the same sorted by the whole Version(v), local
included (packaging's own order, which our comparison deliberately does not follow for a local version); "invalid" are strings packaging rejects.
"""
import json
import sys
from pip._vendor.packaging.version import InvalidVersion, Version

CANDIDATES = [
    "1.0.dev0", "1.0.dev456", "1.0a1", "1.0a2.dev456", "1.0a12.dev456", "1.0a12", "1.0b1.dev456", "1.0b2",
    "1.0b2.post345.dev456", "1.0b2.post345", "1.0rc1.dev456", "1.0rc1", "1.0", "1.0+abc.5", "1.0+abc.7",
    "1.0+5", "1.0.post456.dev34", "1.0.post456", "1.0.0", "1.0.1", "1.1.dev1", "1.1", "2.0", "2.0.0.0", "2!0.1",
    "1!1.0", "1!1.0.post1", "0.9", "0.9.9", "10.0", "9.99", "1.10", "1.9",
    "0.2.0-beta1", "1.8c1", "1.0-1", "v1.0", "V1.0", "1.0RC1", "  1.0  ", "1.0-ALPHA-2", "1.0.PRE3", "1.0a-", "1.0preview",
    "1.0.rev2", "1.0-r3", "1.0post", "1.0.post", "1.0dev", "1.0_dev_2", "1.0a", "1.0.b", "1.0+Ubuntu_1-2",
    "1.0+007", "001.0002", "1.0.0.0.0.1", "1.0-0", "1.0.post0", "1.0.dev00", "00!1.0", "1.0a1.post2.dev3+L.0",
    "12345678901234567890123456789012345678901234567890.1",
]
INVALID = [
    "diablo-1", "", "1.0.", ".1.0", "1..0", "1.0+", "1.0+a..b", "1!", "!1.0", "1.0-", "abc", "1.0 beta", "1.0.0.x",
    "1.0+local!", "1.0.dev.post", "a1.0", "1_0",
]

valid, publics = {}, {}
for s in CANDIDATES:
    try:
        v = Version(s)
    except InvalidVersion:
        print("candidate rejected by packaging: %r" % s, file=sys.stderr)
        sys.exit(1)
    valid[s] = str(v)
    publics[s] = Version(v.public)

ordered = sorted(CANDIDATES, key=lambda s: publics[s])
groups = []
for s in ordered:
    if groups and publics[groups[-1][0]] == publics[s]:
        groups[-1].append(s)
    else:
        groups.append([s])
fulls = {s: Version(s) for s in CANDIDATES}
groups_full = []
for s in sorted(CANDIDATES, key=lambda s: fulls[s]):
    if groups_full and fulls[groups_full[-1][0]] == fulls[s]:
        groups_full[-1].append(s)
    else:
        groups_full.append([s])
for s in INVALID:
    try:
        Version(s)
        print("invalid candidate accepted by packaging: %r" % s, file=sys.stderr)
        sys.exit(1)
    except InvalidVersion:
        pass
json.dump({"valid": valid, "order": groups, "orderFull": groups_full, "invalid": INVALID}, sys.stdout, indent=1, ensure_ascii=False)
print()
