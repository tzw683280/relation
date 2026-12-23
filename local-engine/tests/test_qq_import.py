"""Only synthetic SQLite keys. Never opens a client, account or real database."""
import hashlib
import sqlite3
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from connectors.qq_reader import _parse_selection, _verified_cursor, _selected_rows


class QqImportTest(unittest.TestCase):
    def setUp(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        self.reader = SimpleNamespace(msg=db, uin="12345")
        self.session = "qq:12345:private:peer"
        self.proof = dict(count=2, digest=hashlib.sha256(b"99:2\n99:9007199254740993\n").hexdigest())
        db.executescript("""
            CREATE TABLE c2c_msg_table([40050], [40001], [40021], [40800]);
            INSERT INTO c2c_msg_table VALUES
              (99,9007199254740993,'peer','a'),(99,2,'peer','a'),
              (80,1,'other','a'),(90,3,'peer',''),(100,4,'peer','a');
            CREATE TABLE group_msg_table AS SELECT * FROM c2c_msg_table;
        """)

    def test_only_exact_prefix_can_skip_history(self):
        for kind in ("private", "group"):
            self.assertEqual(_verified_cursor(self.reader, kind, "peer", self.proof), (99, 9007199254740993))
        self.reader.msg.execute("INSERT INTO c2c_msg_table VALUES (88,5,'peer','a')")
        self.assertEqual(_verified_cursor(self.reader, "private", "peer", self.proof), (None, None))
        self.reader.msg.execute("UPDATE group_msg_table SET [40001]=3 WHERE [40001]=2")
        self.assertEqual(_verified_cursor(self.reader, "group", "peer", self.proof), (None, None))

    def test_range_ignores_history_and_page_cursor_preserves_64_bit_ids(self):
        from unittest.mock import patch
        spec = _parse_selection(self.reader, [dict(externalId=self.session, coverage=self.proof)])[self.session]
        with patch("connectors.qq_reader._read_rows") as read:
            _selected_rows(self.reader, "private", "peer", spec, "2025-01-01", None, 10)
            self.assertEqual(read.call_args.args[5:7], (None, None))
            _selected_rows(self.reader, "private", "peer", spec, None, None, 10)
            self.assertEqual(read.call_args.args[5:7], (99, 9007199254740993))

    def test_no_empty_or_partial_selection_falls_back_to_all(self):
        for raw in (None, [], ["invalid"], [self.session, "qq:22345:group:12"],
                    [self.session, self.session], [f"qq:12345:group:{i}" for i in range(201)]):
            with self.assertRaises(ValueError):
                _parse_selection(self.reader, raw)
        self.assertEqual(list(_parse_selection(self.reader, [self.session])), [self.session])


if __name__ == "__main__":
    unittest.main()
