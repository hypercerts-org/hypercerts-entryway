"""Contributors: native tests for tests/atmosphere/stage_image.py (no Docker)."""
import hashlib
import io
import json
import pathlib
import sys
import tarfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import stage_image  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[2]
RECORD = json.loads((ROOT / 'tests/atmosphere/pds-release.json').read_text())
STAGE = json.loads((ROOT / 'tests/support/pds-stage/stage.json').read_text())
PACKAGE = f"app/node_modules/.pnpm/@atproto+pds@{RECORD['atprotoPdsVersion']}/node_modules/@atproto/pds"
OTHER = f'{PACKAGE}/dist/index.js'


def archive(files):
    """A tar of path -> bytes | ('mode', bytes) | ('link', target)."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as tar:
        for path, value in files.items():
            info = tarfile.TarInfo(path)
            info.mtime = 12345
            if isinstance(value, tuple) and value[0] == 'link':
                info.type = tarfile.SYMTYPE
                info.linkname = value[1]
                tar.addfile(info)
                continue
            mode, content = value if isinstance(value, tuple) else (0o644, value)
            info.mode = mode
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    buffer.seek(0)
    return stage_image.read_entries(buffer)


def sha(content):
    return hashlib.sha256(content).hexdigest()


class CompareEntries(unittest.TestCase):
    def setUp(self):
        self.expected_content = {path: path.encode() + b' staged' for path in stage_image.overlay_paths(RECORD, STAGE)}
        self.expected = {path: sha(content) for path, content in self.expected_content.items()}
        self.base = {path: path.encode() for path in self.expected} | {OTHER: b'same', 'app/link': ('link', 'x')}
        self.staged = dict(self.base) | self.expected_content

    def compare(self, staged=None, expected=None):
        return stage_image.compare_entries(archive(self.base), archive(staged or self.staged), expected or self.expected)

    def test_overlay_paths_are_the_four_files_under_the_pinned_package(self):
        self.assertEqual(len(self.expected), 4)
        self.assertTrue(all(path.startswith(PACKAGE + '/dist/api/com/atproto/') for path in self.expected))
        self.assertEqual({path.rsplit('/', 1)[1] for path in self.expected}, {
            'createAccount.js', 'createAccount.js.map', 'getRecommendedDidCredentials.js', 'getRecommendedDidCredentials.js.map'})

    def test_exactly_the_expected_paths_differ(self):
        self.assertEqual(self.compare(), sorted(self.expected))

    def test_an_extra_changed_path_fails(self):
        with self.assertRaisesRegex(ValueError, 'differs in'):
            self.compare(self.staged | {OTHER: b'changed'})

    def test_an_expected_path_left_unchanged_fails(self):
        unchanged = next(iter(self.expected))
        with self.assertRaisesRegex(ValueError, 'differs in'):
            self.compare(self.staged | {unchanged: self.base[unchanged]})

    def test_an_added_path_fails(self):
        with self.assertRaisesRegex(ValueError, 'adds'):
            self.compare(self.staged | {'app/new': b'x'})

    def test_a_removed_path_fails(self):
        staged = dict(self.staged)
        del staged[OTHER]
        with self.assertRaisesRegex(ValueError, 'removes'):
            self.compare(staged)

    def test_a_mode_change_fails(self):
        with self.assertRaisesRegex(ValueError, 'differs in'):
            self.compare(self.staged | {OTHER: (0o755, b'same')})

    def test_a_changed_link_target_fails(self):
        with self.assertRaisesRegex(ValueError, 'differs in'):
            self.compare(self.staged | {'app/link': ('link', 'y')})

    def test_a_wrong_hash_fails(self):
        path = next(iter(self.expected))
        with self.assertRaisesRegex(ValueError, 'stage.json names'):
            self.compare(expected=self.expected | {path: '0' * 64})


class LabelsAndLayers(unittest.TestCase):
    def labels(self, **override):
        values = {
            'base-image': RECORD['image'],
            'atproto-revision': STAGE['atprotoRevision'],
            'port-tree': STAGE['port']['tree'],
            'patch-sha256': STAGE['patch']['sha256'],
        } | override
        return {stage_image.LABEL_PREFIX + name: value for name, value in values.items()}

    def test_matching_labels_pass(self):
        stage_image.check_labels(self.labels(), RECORD, STAGE)

    def test_each_label_is_enforced(self):
        for name in ['base-image', 'atproto-revision', 'port-tree', 'patch-sha256']:
            with self.assertRaises(ValueError, msg=name):
                stage_image.check_labels(self.labels(**{name: 'other'}), RECORD, STAGE)
        with self.assertRaises(ValueError):
            stage_image.check_labels(None, RECORD, STAGE)

    def test_staged_layers_are_the_recorded_layers_plus_one(self):
        recorded = [f'sha256:{index}' for index in range(9)]
        stage_image.check_layers(recorded, recorded + ['sha256:new'])
        for staged in (recorded, recorded + ['a', 'b'], ['x'] + recorded[1:] + ['new']):
            with self.assertRaises(ValueError):
                stage_image.check_layers(recorded, staged)


if __name__ == '__main__':
    unittest.main()
