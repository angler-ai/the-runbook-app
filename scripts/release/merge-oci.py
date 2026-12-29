"""Combine two native BuildKit OCI archives without a staging registry.

Keep the image and attestation descriptors and their blobs byte-for-byte.
Only the multi-platform index and the OCI layout's root descriptor change.
"""
import hashlib
import io
import json
import re
import sys
import tarfile

INDEX = "application/vnd.oci.image.index.v1+json"


def add_json(archive, name, value):
    data = json.dumps(value, separators=(",", ":")).encode()
    digest = hashlib.sha256(data).hexdigest()
    member = tarfile.TarInfo(name or "blobs/sha256/" + digest)
    member.size = len(data)
    archive.addfile(member, io.BytesIO(data))
    return {"mediaType": INDEX, "size": len(data), "digest": "sha256:" + digest}


def native_index(source, arch):
    root, = json.load(source.extractfile("index.json"))["manifests"]
    if root["mediaType"] != INDEX or not re.fullmatch(r"sha256:[0-9a-f]{64}", root["digest"]):
        raise ValueError(f"expected a BuildKit OCI index for {arch}")
    raw = source.extractfile("blobs/" + root["digest"].replace(":", "/")).read()
    if "sha256:" + hashlib.sha256(raw).hexdigest() != root["digest"]:
        raise ValueError("invalid native index digest")
    manifests = json.loads(raw)["manifests"]
    images = [m for m in manifests if m.get("annotations", {}).get("vnd.docker.reference.type") != "attestation-manifest"]
    if len(images) != 1 or images[0]["platform"]["os"] != "linux" or images[0]["platform"]["architecture"] != arch:
        raise ValueError(f"expected one linux/{arch} image")
    if len(manifests) < 2 or any(m["annotations"].get("vnd.docker.reference.digest") != images[0]["digest"]
                                  for m in manifests if m is not images[0]):
        raise ValueError(f"missing or mismatched {arch} attestations")
    # Each native build stamps its own creation time. Only the tags must agree.
    tags = {key: value for key, value in root.get("annotations", {}).items() if key != "org.opencontainers.image.created"}
    return tags, manifests


def merge(amd, arm, destination):
    seen = set()
    manifests = []
    with tarfile.open(destination, "w") as out:
        # Without these entries skopeo creates the directories itself and
        # chowns them to root, which fails when it doesn't run as root.
        for name in ("blobs", "blobs/sha256"):
            member = tarfile.TarInfo(name)
            member.type = tarfile.DIRTYPE
            member.mode = 0o755
            out.addfile(member)
        for arch, path in [("amd64", amd), ("arm64", arm)]:
            with tarfile.open(path, "r:") as source:
                annotations, native = native_index(source, arch)
                if arch == "amd64":
                    tags = annotations
                elif annotations != tags:
                    raise ValueError("native image tags differ")
                manifests.extend(native)
                for item in source:
                    if item.name in seen or not re.fullmatch(r"blobs/sha256/[0-9a-f]{64}", item.name):
                        continue
                    if not item.isfile():
                        raise ValueError("expected a regular OCI blob")
                    seen.add(item.name)
                    out.addfile(item, source.extractfile(item))
        descriptor = add_json(out, None, {"schemaVersion": 2, "mediaType": INDEX, "manifests": manifests})
        descriptor["annotations"] = tags
        add_json(out, "oci-layout", {"imageLayoutVersion": "1.0.0"})
        add_json(out, "index.json", {"schemaVersion": 2, "manifests": [descriptor]})


if __name__ == "__main__":
    merge(*sys.argv[1:])
