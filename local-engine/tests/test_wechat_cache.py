import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import wechat_cache  # noqa: E402


class WechatCacheTest(unittest.TestCase):
    def test_purge_all_removes_account_and_pending_delete_dirs(self):
        with tempfile.TemporaryDirectory() as root:
            account_dir = os.path.join(root, "wxid_demo")
            pending_dir = os.path.join(root, ".pending-delete-abcdef")
            ignored_dir = os.path.join(root, ".other")
            os.makedirs(account_dir)
            os.makedirs(pending_dir)
            os.makedirs(ignored_dir)

            deleted = wechat_cache.purge_all(root)
            self.assertEqual(deleted, 2)
            self.assertFalse(os.path.exists(account_dir))
            self.assertFalse(os.path.exists(pending_dir))
            self.assertTrue(os.path.exists(ignored_dir))


if __name__ == "__main__":
    unittest.main()
