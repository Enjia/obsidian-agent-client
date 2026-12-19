import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

module_path = Path(__file__).resolve().parents[1] / 'scripts/media_youtube_auth.py'
spec = importlib.util.spec_from_file_location('media_youtube_auth', module_path)
auth = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = auth
spec.loader.exec_module(auth)


class AuthTests(unittest.TestCase):
    def test_only_youtube_requests_use_login(self):
        self.assertTrue(auth.needs_auth(['--ignore-config', '--', 'https://www.youtube.com/watch?v=test']))
        self.assertTrue(auth.needs_auth(['https://youtu.be/test']))
        for args in [['--version'], ['https://bilibili.com/video/123'],
                     ['https://youtube.com.evil.example/watch'],
                     ['--cookies', 'explicit.txt', 'https://youtube.com/watch?v=test']]:
            self.assertFalse(auth.needs_auth(args))

    def test_login_stays_in_memory_and_arguments_are_unchanged(self):
        jar = object()
        args = ['--ignore-config', '--', 'https://youtube.com/watch?v=test']
        seen = []
        with patch('tempfile.TemporaryDirectory', side_effect=AssertionError('credential disk write')):
            code = auth.run(args, cookie_loader=lambda: jar,
                            cli_runner=lambda a, j: seen.append((a, j)) or 7)
        self.assertEqual(code, 7)
        self.assertEqual(seen, [(args, jar)])

    def test_no_credentials_loaded_for_other_sites(self):
        with patch.object(auth, 'load_youtube_cookies', side_effect=AssertionError('unexpected read')):
            seen = []
            auth.run(['https://bilibili.com/video/123'],
                     cli_runner=lambda args, jar: seen.append((args, jar)) or 0)
            self.assertEqual(seen, [(['https://bilibili.com/video/123'], None)])

    def test_cli_uses_jar_and_restores_class_after_failure(self):
        import yt_dlp
        base = yt_dlp.YoutubeDL
        jar = object()
        def cli(args):
            instance = object.__new__(yt_dlp.YoutubeDL)
            self.assertIs(instance.cookiejar, jar)
            raise SystemExit(7)
        with patch.object(yt_dlp, 'main', side_effect=cli):
            self.assertEqual(auth.invoke_cli(['test'], jar), 7)
        self.assertIs(yt_dlp.YoutubeDL, base)

if __name__ == '__main__':
    unittest.main()
