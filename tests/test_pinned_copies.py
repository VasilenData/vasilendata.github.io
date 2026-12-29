"""The live monitor runs a copy of web/revertjoin.mjs from wiki-stream-lakehouse; the copy must stay pinned."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from tools.verify_labs import ROOT, check_pinned_copies

BODY = b'export const answer = 42;\n'


class PinnedCopyChecks(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.folder = self.root / 'projects/demo'
        self.folder.mkdir(parents=True)
        (self.folder / 'join.mjs').write_bytes(BODY)
        self.pin = {'file': 'join.mjs', 'commit': 'a' * 40, 'path': 'web/join.mjs',
                    'sha256': hashlib.sha256(BODY).hexdigest()}

    def check(self):
        (self.folder / 'SOURCE.json').write_text(json.dumps(self.pin), encoding='utf-8')
        return check_pinned_copies(self.root)

    def test_matching_copy_passes(self):
        self.assertEqual(self.check(), [])

    def test_edited_copy_fails(self):
        (self.folder / 'join.mjs').write_bytes(BODY.replace(b'42', b'43'))
        self.assertIn('differs from web/join.mjs at aaaaaaa', self.check()[0])

    def test_missing_copy_fails(self):
        (self.folder / 'join.mjs').unlink()
        self.assertIn('is missing', self.check()[0])

    def test_short_commit_fails(self):
        self.pin['commit'] = 'aaaaaaa'
        self.assertIn('full 40-character SHA', self.check()[0])

    def test_site_monitor_is_pinned(self):
        pin = json.loads((ROOT / 'projects/wiki-reverts/live/SOURCE.json').read_text(encoding='utf-8'))
        self.assertEqual(pin['path'], 'web/revertjoin.mjs')
        self.assertEqual(check_pinned_copies(ROOT), [])


if __name__ == '__main__':
    unittest.main()
