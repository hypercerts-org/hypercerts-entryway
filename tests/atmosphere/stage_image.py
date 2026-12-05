"""Contributors: prove the staged PDS image differs from the recorded one only in the patched files.

Live preparation exports a container created (never started) from each image and
calls `check`. The comparison functions are pure so tests/atmosphere/
stage_image_test.py can exercise them with synthetic archives.
"""
import hashlib
import json
import pathlib
import sys
import tarfile

LABEL_PREFIX = 'io.entryway.pds-stage.'


def read_entries(stream):
    """Map every archive path to its type, mode, owner, size, content hash and link target.

    Modification times are not recorded: a rebuilt layer changes them.
    """
    entries = {}
    with tarfile.open(fileobj=stream, mode='r|') as archive:
        for member in archive:
            digest = None
            if member.isreg():
                content = archive.extractfile(member)
                hasher = hashlib.sha256()
                for block in iter(lambda: content.read(1 << 20), b''):
                    hasher.update(block)
                digest = hasher.hexdigest()
            entries[member.name.rstrip('/')] = {
                'type': member.type.decode(),
                'mode': member.mode,
                'uid': member.uid,
                'gid': member.gid,
                'size': member.size if member.isreg() else 0,
                'sha256': digest,
                'link': member.linkname if member.issym() or member.islnk() else None,
            }
    return entries


def overlay_paths(record, stage):
    """The image path of each overlay file, with the sha256 stage.json expects."""
    package = f"app/node_modules/.pnpm/@atproto+pds@{record['atprotoPdsVersion']}/node_modules/@atproto/pds"
    return {f"{package}/{item['path']}": item['sha256'] for item in stage['overlay']}


def compare_entries(recorded, staged, expected):
    """Fail unless exactly the `expected` paths (path -> sha256) differ."""
    added = sorted(set(staged) - set(recorded))
    removed = sorted(set(recorded) - set(staged))
    if added or removed:
        raise ValueError(f'staged image adds {added} and removes {removed}')
    differing = sorted(path for path in recorded if recorded[path] != staged[path])
    if differing != sorted(expected):
        raise ValueError(f'staged image differs in {differing}, expected exactly {sorted(expected)}')
    for path, digest in expected.items():
        if staged[path]['sha256'] != digest:
            raise ValueError(f"{path} has sha256 {staged[path]['sha256']}, stage.json names {digest}")
    return differing


def check_labels(labels, record, stage):
    expected = {
        'base-image': record['image'],
        'atproto-revision': stage['atprotoRevision'],
        'port-tree': stage['port']['tree'],
        'patch-sha256': stage['patch']['sha256'],
    }
    actual = {name: (labels or {}).get(LABEL_PREFIX + name) for name in expected}
    if actual != expected:
        raise ValueError(f'staged image labels {actual} differ from {expected}')


def check_layers(recorded_layers, staged_layers):
    """The staged image's layers are the recorded image's nine plus one."""
    if staged_layers[:len(recorded_layers)] != recorded_layers or len(staged_layers) != len(recorded_layers) + 1:
        raise ValueError('staged image layers are not the recorded layers plus one')


def main(argv):
    record_path, stage_path, recorded_tar, staged_tar, labels_path, recorded_layers, staged_layers = argv
    record = json.loads(pathlib.Path(record_path).read_text())
    stage = json.loads(pathlib.Path(stage_path).read_text())
    with open(recorded_tar, 'rb') as recorded, open(staged_tar, 'rb') as staged:
        differing = compare_entries(read_entries(recorded), read_entries(staged), overlay_paths(record, stage))
    check_labels(json.loads(pathlib.Path(labels_path).read_text()), record, stage)
    check_layers(json.loads(pathlib.Path(recorded_layers).read_text()), json.loads(pathlib.Path(staged_layers).read_text()))
    for path in differing:
        print(f'staged-pds-overlay={path}')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (ValueError, OSError, tarfile.TarError, KeyError) as error:
        sys.exit(f'staged PDS image check failed: {error}')
