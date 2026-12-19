"""Local yt-dlp adapter: use authorized Tabbit login only for YouTube URLs.

Install beside the isolated media-tools environment, not in the Obsidian vault.
Cookie values are never logged or saved to configuration.
"""
import json
import sqlite3
import sys
from functools import cached_property
from pathlib import Path
from urllib.parse import urlsplit


def needs_auth(args):
    if any(arg.split('=', 1)[0] in ('--cookies', '--cookies-from-browser', '--no-cookies') for arg in args):
        return False
    urls = args[args.index('--') + 1:] if '--' in args else args
    for arg in urls:
        try:
            url = urlsplit(arg)
            host = (url.hostname or '').lower()
        except ValueError:
            continue
        if url.scheme in ('http', 'https') and (
            host in ('youtube.com', 'youtu.be') or host.endswith('.youtube.com')
        ):
            return True
    return False


class Quiet:
    def debug(self, *args): pass
    def info(self, *args): pass
    def warning(self, *args): pass
    def error(self, *args): pass


def load_youtube_cookies():
    config = Path.home() / '.config/dataalchemy-media-tools/youtube.json'
    if not config.exists():
        return None
    settings = json.loads(config.read_text())
    if not settings.get('enabled', False):
        return None
    profile = settings.get('profile', 'Default')
    if not isinstance(profile, str) or profile not in ('Default',) and not (
        profile.startswith('Profile ') and profile[8:].isdigit()
    ):
        raise ValueError('Invalid Tabbit profile; select Default or Profile N.')
    if sys.platform != 'darwin':
        raise ValueError('This Tabbit login adapter currently supports macOS only.')
    from yt_dlp.cookies import YoutubeDLCookieJar, get_cookie_decryptor, _process_chrome_cookie
    root = Path.home() / 'Library/Application Support/Tabbit'
    database = root / profile / 'Cookies'
    # Read-only database and domain-filtered query: unrelated browser cookies
    # never enter the decryptor, exported jar, or yt-dlp subprocess.
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True) as db:
        version = int(db.execute("SELECT value FROM meta WHERE key='version'").fetchone()[0])
        decryptor = get_cookie_decryptor(str(root), 'Tabbit', Quiet(), meta_version=version)
        db.text_factory = bytes
        rows = db.execute(
            "SELECT host_key,name,value,encrypted_value,path,expires_utc,is_secure "
            "FROM cookies WHERE host_key='youtube.com' OR host_key LIKE '%.youtube.com'"
        ).fetchall()
        jar = YoutubeDLCookieJar()
        for row in rows:
            _, cookie = _process_chrome_cookie(decryptor, *row)
            if cookie:
                jar.set_cookie(cookie)
    if not len(jar):
        raise ValueError('No readable YouTube login in Tabbit. Sign in there and allow its Safe Storage access if macOS asks.')
    return jar


def invoke_cli(args, jar):
    import yt_dlp
    base = yt_dlp.YoutubeDL
    if jar is not None:
        class AuthenticatedYoutubeDL(base):
            @cached_property
            def cookiejar(self):
                return jar
        yt_dlp.YoutubeDL = AuthenticatedYoutubeDL
    try:
        yt_dlp.main(args)
        return 0
    except SystemExit as result:
        return result.code if isinstance(result.code, int) else (1 if result.code else 0)
    finally:
        yt_dlp.YoutubeDL = base


def run(args, *, cookie_loader=None, cli_runner=None):
    jar = (cookie_loader or load_youtube_cookies)() if needs_auth(args) else None
    return (cli_runner or invoke_cli)(args, jar)


if __name__ == '__main__':
    try:
        raise SystemExit(run(sys.argv[1:]))
    except (OSError, ValueError, sqlite3.Error):
        print('YouTube login could not be read. Check Tabbit login and macOS permission; no credentials were logged.', file=sys.stderr)
        raise SystemExit(1)
