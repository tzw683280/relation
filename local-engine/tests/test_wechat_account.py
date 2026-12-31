"""Synthetic file metadata only. Never connect to a desktop client."""
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import engine_cli as engine


class AccountTest(unittest.TestCase):
    accounts = [{"wxid": name, "db_storage": os.path.join("root", name, "db_storage")}
                for name in ("old", "new")]

    def resolve(self, paths, owner="me"):
        client = Mock()
        client.name.return_value = "Weixin.exe"
        client.username.return_value = owner
        client.open_files.return_value = [SimpleNamespace(path=os.path.join(
            "root", name, "db_storage", "session", "session.db-wal")) for name in paths]
        me = Mock()
        me.username.return_value = "me"
        with patch("psutil.Process", side_effect=[me, client]):
            result = engine.active_accounts(self.accounts, [{"pid": 1}])
        if owner != "me":
            client.open_files.assert_not_called()
        return result

    def test_only_current_user_and_exact_source(self):
        self.assertEqual(self.resolve(["new", "new"]), [self.accounts[1]])
        self.assertEqual(self.resolve(["new"], "another"), [])
        self.assertEqual(self.resolve(["new2"]), [])
        self.assertEqual(self.resolve([]), [])

    def test_switch_rejects_previous_and_does_not_guess_among_two(self):
        with patch.object(engine.wpaths, "list_account_dirs", return_value=self.accounts), \
             patch.object(engine.wkey, "find_weixin_processes", return_value=[]), \
             patch.object(engine, "active_accounts", return_value=self.accounts) as active:
            self.assertIsNone(engine.pick_account(None))
            self.assertEqual(engine.pick_account("new"), self.accounts[1])
            active.return_value = [self.accounts[1]]
            self.assertIsNone(engine.pick_account("old"))
            self.assertEqual(engine.pick_account(None), self.accounts[1])
