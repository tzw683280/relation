"""Synthetic, disposable SQLite fixtures only. No desktop client access."""
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import engine_cli as engine
from engine_cli import Wx4Data, _message_page, _sources
import zstandard


class PageTest(unittest.TestCase):
    def fixture(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        with closing(sqlite3.connect(root / "contact.db")) as con:
            con.executescript("""
                CREATE TABLE contact(username, flag, local_type);
                INSERT INTO contact VALUES ('test',2,1);
                CREATE TABLE chat_room(id, username);
                INSERT INTO chat_room VALUES (1,'group@chatroom');
                CREATE TABLE chatroom_member(room_id,member_id);
            """)
        with closing(sqlite3.connect(root / "session.db")) as con:
            con.executescript("""
                CREATE TABLE SessionTable(username);
                INSERT INTO SessionTable VALUES ('test'), ('group@chatroom');
            """)
        table = Wx4Data.msg_table_for("test")
        for shard in (0, 1):
            with closing(sqlite3.connect(root / f"message_{shard}.db")) as con:
                con.executescript(f"""
                    CREATE TABLE {table}(local_id INTEGER PRIMARY KEY, create_time, local_type,
                        message_content, compress_content, server_id, sort_seq, real_sender_id, packed_info_data);
                    INSERT INTO {table} VALUES (1,99,1,'body-{shard}',NULL,0,1,0,NULL);
                """)
        return root

    def test_truncated_frame_never_imports_a_prefix_or_preview(self):
        root = self.fixture()
        table = Wx4Data.msg_table_for("test")
        for known in (True, False):
            compressor = zstandard.ZstdCompressor(write_content_size=known, write_checksum=True)
            good = compressor.compress(b"a" * 300000)
            oversized = compressor.compress(b"b" * (4 * 1024 * 1024 + 1))
            for frame in (good[:-8], good[:-1], oversized, good):
                with self.subTest(known=known, size=len(frame)):
                    with closing(sqlite3.connect(root / "message_0.db")) as con:
                        con.execute(f"UPDATE {table} SET compress_content=?", (frame,))
                        con.commit()
                    with closing(Wx4Data(str(root))) as data:
                        rows, total, scanned, errors = _message_page(data, self.page_args(root))
                    self.assertEqual((total, scanned), (2, 2))
                    self.assertEqual(errors, int(frame != good))
                    expected = ["a" * 300000, "body-1"] if frame == good else ["body-1"]
                    self.assertEqual([r["text"] for r in rows], expected)

    def page_args(self, root):
        return SimpleNamespace(wxid="fixture", cache_dir=str(root), session="test",
                               start=None, end=None, offset=0, limit=10)

    def test_changed_or_missing_copy_cannot_renumber_messages_or_media(self):
        root = self.fixture()
        args = self.page_args(root)
        account = dict(wxid=args.wxid, path=str(root), db_storage=str(root))
        sources = _sources(root)
        engine._write_cache_marker(root, str(root), sources, False,
                                   {key: stamp[0] for key, stamp in sources.items()})
        with patch.object(engine, "pick_account", return_value=account), patch.object(engine, "emit") as emit:
            engine.cmd_messages(args)
            original = emit.call_args.args[0]["data"]
            self.assertFalse(original["partial"])
            self.assertEqual([r["shard"] for r in original["items"]], [0, 1])
            for removed in (False, True):
                path = root / "message_0.db"
                if removed:
                    path.unlink()
                else:
                    path.write_bytes(b"damaged copy")
                engine.cmd_messages(args)
                page = emit.call_args.args[0]["data"]
                self.assertTrue(page["partial"])
                self.assertNotEqual(original["snapshot"], page["snapshot"])
                self.assertEqual(page["items"], original["items"][1:])
                with closing(engine._open(args)[0]) as data:
                    self.assertEqual([m["shard"] for m in data.messages("test")], [1])

    def test_missing_tables_report_partial_without_relaxing_group_access(self):
        for name, table in (("contact", "chat_room"), ("session", "SessionTable")):
            root = self.fixture()
            with closing(sqlite3.connect(root / f"{name}.db")) as con:
                con.execute(f"DROP TABLE {table}")
            with closing(Wx4Data(str(root))) as data:
                names = [row["username"] for row in data.sessions()]
                self.assertTrue(data.partial)
                self.assertIn("test", names)
                if name == "contact":
                    self.assertNotIn("group@chatroom", names)
                    self.assertIsNone(data.session_kind("group@chatroom"))

    def test_last_second_and_bad_payload(self):
        with tempfile.TemporaryDirectory() as tmp:
            table = Wx4Data.msg_table_for("test")
            payload = zstandard.ZstdCompressor(write_content_size=False).compress("中文".encode())
            for shard, entries in enumerate([[payload, b"\x28\xb5\x2f\xfd\x00"], ["保留"], []]):
                con = sqlite3.connect(str(Path(tmp) / f"message_{shard}.db"))
                try:
                    con.execute(f'CREATE TABLE {table}(local_id INTEGER PRIMARY KEY, create_time, local_type, message_content)')
                    for i, data in enumerate(entries):
                        con.execute(f'INSERT INTO {table} VALUES (?,99,1,?)', (i+1, data))
                    con.execute(f"INSERT INTO {table} VALUES (10,100,1,'outside')")
                    con.commit()
                finally:
                    con.close()
            data = Wx4Data(tmp)
            try:
                args = SimpleNamespace(session="test", start=99, end=99, offset=0, limit=2)
                rows, total, scanned, errors = _message_page(data, args)
                self.assertEqual((total, scanned, errors), (3, 2, 1))
                self.assertEqual([m["text"] for m in rows], ["中文"])
                args.offset = scanned
                rows, total, scanned, errors = _message_page(data, args)
                self.assertEqual([m["text"] for m in rows], ["保留"])
                self.assertEqual((total, scanned, errors), (3, 1, 0))
            finally:
                data.close()

    def test_wal_and_profile_invalidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "message_0.db").touch()
            (root / "contact.db").write_bytes(b"fixture")
            before = _sources(tmp)
            self.assertEqual(len(before), 1)
            (root / "contact.db-wal").write_bytes(b"update")
            self.assertNotEqual(before, _sources(tmp))

    def test_missing_or_corrupt_contact_db_marks_partial(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Wx4Data(tmp)
            try:
                self.assertTrue(data.partial)
            finally:
                data.close()
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "contact.db").write_bytes(b"not a sqlite database")
            data = Wx4Data(tmp)
            try:
                self.assertTrue(data.partial)
                self.assertEqual(data.contacts, {})
            finally:
                data.close()


if __name__ == "__main__":
    unittest.main()
