"""ChromeHA checks. Run with Python 3.12 + PyYAML, bash and node; --online probes registries."""

import argparse
import io
import json
import os
import re
import shlex
import subprocess
import tarfile
from pathlib import Path
from urllib.request import Request, urlopen

import yaml

ROOT = Path(__file__).resolve().parents[1]
ADDON = ROOT / "chromium"
# Supervisor key -> (OCI architecture, Alpine repository directory)
TARGETS = {"amd64": ("amd64", "x86_64"), "aarch64": ("arm64", "aarch64")}
ASSETS = ("index.html", "ui.css", "ui.js", "extras.js", "extras.css")


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def valid_default(rule, value):
    if isinstance(rule, list):
        return isinstance(value, list) and all(valid_default(rule[0], v) for v in value)
    if rule == "bool":
        return type(value) is bool
    if rule == "str":
        return isinstance(value, str)
    if bounds := re.fullmatch(r"int\((\d+),(\d+)\)", rule):
        return type(value) is int and int(bounds[1]) <= value <= int(bounds[2])
    if choices := re.fullmatch(r"list\((.+)\)", rule):
        return value in choices[1].split("|")
    raise SystemExit(f"Unsupported schema rule: {rule}")


def metadata():
    cfg = json.loads((ADDON / "config.json").read_text())
    repo = yaml.safe_load((ROOT / "repository.yaml").read_text())
    require(repo["url"] == cfg["url"] and repo["maintainer"], "Repository metadata mismatch")
    require(cfg["slug"] == "chromium_ha" and cfg["name"], "Unexpected add-on identity")
    require(re.fullmatch(r"2\.\d+\.\d+", cfg["version"]), "Expected ChromeHA 2.x.y")
    require(sorted(cfg["arch"]) == sorted(TARGETS) == sorted(cfg["build_from"]),
            "arch and build_from must cover amd64 and aarch64")
    for arch, image in cfg["build_from"].items():
        require(re.fullmatch(rf"ghcr\.io/home-assistant/{arch}-base:3\.\d+", image),
                f"Invalid build_from[{arch}]: {image}")
    require(cfg["ingress"] is True and 1 <= cfg["ingress_port"] <= 65535
            and not cfg.get("ports") and not cfg.get("host_network"), "Expected ingress only")
    require(cfg["ingress_entry"] == "index.html", "Supervisor adds the leading slash; use index.html")
    keys = cfg["schema"].keys()
    require(cfg["options"].keys() == keys, "Options/schema mismatch")
    for key, value in cfg["options"].items():
        require(valid_default(cfg["schema"][key], value), f"Invalid default: {key}")
    uk = yaml.safe_load((ADDON / "translations/uk.yaml").read_text())["configuration"]
    require(keys == uk.keys(), f"Ukrainian translation mismatch: {keys ^ uk.keys()}")
    for folder in (ADDON / "translations", ROOT / ".github/workflows"):
        for path in folder.glob("*.y*ml"):
            require(isinstance(yaml.safe_load(path.read_text()), dict), f"Invalid YAML: {path}")
    print(cfg["name"], cfg["version"])
    return cfg


def sources(dockerfile):
    require(re.search(r"^FROM\s+(?:\$BUILD_FROM|\$\{BUILD_FROM\})(?:\s|$)", dockerfile, re.M),
            "Dockerfile must use BUILD_FROM")
    subprocess.run(["bash", "-n", ADDON / "run.sh"], check=True)
    gateway = ADDON / "gateway.py"
    require(gateway.is_file() and gateway.stat().st_size, f"Missing or empty: {gateway}")
    compile(gateway.read_bytes(), str(gateway), "exec")
    for asset in ASSETS:
        path = ADDON / "web" / asset
        require(path.is_file() and path.read_text().strip(), f"Missing or empty: {path}")
        if path.suffix == ".js":
            subprocess.run(["node", "--input-type=module", "--check"], input=path.read_bytes(), check=True)


def fetch(url, **headers):
    with urlopen(Request(url, headers=headers), timeout=30) as response:
        return response.read()


def manifest(image, machine):
    repo, tag = image.removeprefix("ghcr.io/").split(":")
    auth = fetch(f"https://ghcr.io/token?scope=repository:{repo}:pull&service=ghcr.io")
    token = json.loads(auth)["token"]
    index = json.loads(fetch(f"https://ghcr.io/v2/{repo}/manifests/{tag}",
                             Authorization=f"Bearer {token}",
                             Accept="application/vnd.oci.image.index.v1+json, "
                                    "application/vnd.docker.distribution.manifest.list.v2+json"))
    platforms = [m.get("platform", {}) for m in index["manifests"]]
    require(any(p.get("os") == "linux" and p.get("architecture") == machine for p in platforms),
            f"{image} lacks linux/{machine}")
    print(image, f"linux/{machine}")


def dependencies(dockerfile):
    # Parse the single apk command, not the retry loop or its shell conditions.
    command = re.search(r"\bapk add --no-cache\s+([^;\n]+)", dockerfile.replace("\\\n", " "))
    if not command:
        raise SystemExit("Cannot identify Dockerfile apk dependencies")
    names = [word.split("$", 1)[0].split("=", 1)[0] for word in shlex.split(command[1])]
    require({"chromium", "novnc", "py3-aiohttp"}.issubset(names), "Missing runtime packages")
    return names


CHROMIUM_BASELINE = '158.0.8127.107-r0'


def check_chromium(version, arch):
    def parts(value):
        require(re.fullmatch(r'\d+\.\d+\.\d+\.\d+-r\d+', value), 'Unexpected Chromium package format')
        return tuple(map(int, re.findall(r'\d+', value)))
    require(parts(version) >= parts(CHROMIUM_BASELINE), f'{arch}: old Chromium {version}')
    if parts(version) > parts(CHROMIUM_BASELINE):
        print(f'::warning title=Chromium update::{arch}: {CHROMIUM_BASELINE} -> {version}; rebuild ChromeHA')


def packages(branch, arch, pin, required):
    available = {}
    for repo in ("main", "community"):
        url = f"https://dl-cdn.alpinelinux.org/alpine/v{branch}/{repo}/{arch}/APKINDEX.tar.gz"
        with tarfile.open(fileobj=io.BytesIO(fetch(url)), mode="r:gz") as archive:
            index = archive.extractfile("APKINDEX")
            if index is None:
                raise SystemExit(f"No APKINDEX in {url}")
            data = index.read().decode()
        available.update(re.findall(r"^P:(.+)\nV:(.+)$", data, re.M))
    for package in required:
        require(package in available, f"Missing Alpine {branch}/{arch}: {package}")
    print(f"Alpine {branch}/{arch}:", *(f"{p}={available[p]}" for p in required))
    check_chromium(available["chromium"], arch)
    if summary := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as report:
            print(f"- Alpine {branch} `{arch}`: Chromium `{available['chromium']}`", file=report)
    if pin and available["chromium"] != pin:
        return f"{arch}: Chromium pin {pin} unavailable; Alpine offers {available['chromium']}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--online", action="store_true", help="also check GHCR and Alpine")
    args = parser.parse_args()
    cfg = metadata()
    dockerfile = (ADDON / "Dockerfile").read_text()
    if args.online:
        match = re.search(r"^ARG\s+CHROMIUM_VERSION=(.*)$", dockerfile, re.M)
        pin = match.group(1).strip(" \"'") if match else None
        required = dependencies(dockerfile)
        errors = []
        for arch, (machine, apk_arch) in TARGETS.items():
            image = cfg["build_from"][arch]
            manifest(image, machine)
            error = packages(image.split(":")[1], apk_arch, pin, required)
            if error:
                errors.append(error)
        require(not errors, "\n".join(errors))
    sources(dockerfile)
    print("Preflight OK")


if __name__ == "__main__":
    main()
