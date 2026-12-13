#!/bin/sh
set -eu
export DISPLAY=:0 XAUTHORITY=/run/chromeha/Xauthority
# Use the gateway's Python runtime for privilege separation and process groups.
exec python3 -I -u - <<'PY'
import asyncio
import json
import math
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import signal
import socket
import string
import subprocess as sp
import sys
import tarfile
import tempfile
import time
from contextlib import suppress
from urllib.parse import urlsplit

RUN = Path('/run/chromeha')
SECRET = RUN / 'vnc.secret'
PROFILE = Path('/data/chromium')
DOWNLOADS = Path('/share/chromium')
AUTH = os.environ['XAUTHORITY']
DISPLAY = os.environ['DISPLAY']
children = {}
stopping = False


def make_secret():
    SECRET.unlink(missing_ok=True)
    with SECRET.open('x', encoding='ascii') as f:
        os.fchmod(f.fileno(), 0o600)
        f.write(''.join(secrets.choice(string.ascii_letters + string.digits) for _ in range(8)))


def prepare_profile(options):
    # Runs as chrome, never as root. Preserve unknown preferences and session data.
    default = PROFILE / 'Default'
    default.mkdir(exist_ok=True)
    if options['clear_cache_on_start']:
        for name in ('Cache', 'Code Cache', 'GPUCache'):
            cache = default / name
            if cache.is_dir() and not cache.is_symlink():
                shutil.rmtree(cache)
    for name in ('SingletonLock', 'SingletonCookie', 'SingletonSocket'):
        path = PROFILE / name
        if path.is_symlink():
            path.unlink()
    path = default / 'Preferences'
    prefs = json.loads(path.read_text()) if path.exists() else {}
    prefs.setdefault('download', {}).update(default_directory=str(DOWNLOADS), prompt_for_download=False)
    prefs.setdefault('savefile', {})['default_directory'] = str(DOWNLOADS)
    prefs.setdefault('intl', {})['accept_languages'] = options['language']
    prefs.setdefault('webkit', {}).setdefault('webprefs', {})['default_font_size'] = options['font_size']
    prefs.setdefault('partition', {}).setdefault('default_zoom_level', {})['x'] = math.log(options['zoom_percent'] / 100, 1.2)
    prefs.setdefault('browser', {})['show_home_button'] = options['show_home']
    prefs.update(homepage=options['start_url'], homepage_is_newtabpage=False)
    with tempfile.NamedTemporaryFile('w', dir=default, delete=False) as f:
        json.dump(prefs, f)
    os.replace(f.name, path)


def migrate(options, user):
    # Only the old private profile changes ownership, never the entire share.
    for path in (PROFILE, DOWNLOADS):
        if path.is_symlink():
            raise RuntimeError(f'Unexpected symlink: {path}')
        path.mkdir(exist_ok=True)
    if options['backup_profile_on_start'] and any(PROFILE.iterdir()):
        backup = PROFILE.with_name('chromium-backup.tar.gz')
        with tempfile.NamedTemporaryFile(dir=PROFILE.parent, delete=False) as f:
            try:
                with tarfile.open(fileobj=f, mode='w:gz', dereference=False) as archive:
                    archive.add(PROFILE, arcname='chromium')
                f.flush()
                os.fsync(f.fileno())
                os.replace(f.name, backup)
            finally:
                Path(f.name).unlink(missing_ok=True)
    if PROFILE.stat().st_uid != user.pw_uid:
        for root, dirs, files, fd in os.fwalk(PROFILE):
            for name in files + dirs:
                os.chown(name, user.pw_uid, user.pw_gid, dir_fd=fd, follow_symlinks=False)
    for path in (PROFILE, DOWNLOADS):
        os.chown(path, user.pw_uid, user.pw_gid, follow_symlinks=False)
    PROFILE.chmod(0o700)
    pid = os.fork()
    if not pid:
        os.setgroups([])
        os.setgid(user.pw_gid)
        os.setuid(user.pw_uid)
        prepare_profile(options)
        os._exit(0)
    if os.waitpid(pid, 0)[1]:
        raise RuntimeError('Profile preparation failed; original preferences not replaced')


def browser_args(opt, executable):
    args = [executable, '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
            '--ozone-platform=x11', f'--user-data-dir={PROFILE}', '--profile-directory=Default',
            '--lang=' + opt['language'], '--window-position=0,0', '--start-maximized',
            f"--window-size={opt['window_width']},{opt['window_height']}"]
    if opt['disable_sandbox'] is True:
        print('WARNING: disable_sandbox=true; Chromium process isolation is disabled!')
        args.append('--no-sandbox')
    if opt['disable_gpu']:
        args.extend(['--disable-gpu', '--disable-gpu-shader-disk-cache', '--disable-accelerated-2d-canvas'])
    if opt['cache_size_mb']:
        args.append(f"--disk-cache-size={opt['cache_size_mb'] * 1048576}")
    if opt['kiosk'] and not opt['force_tab_bar']:
        args.append('--kiosk')
    if opt['incognito']:
        args.append('--incognito')
    elif opt['restore_session'] and any((PROFILE / 'Default/Sessions').glob('Session_*')):
        return args + ['--restore-last-session']
    targets = [opt['start_url'], *opt['additional_urls']]
    if opt['force_tab_bar'] and len(targets) == 1:
        targets.append('chrome://newtab/')
    return args + ['--', *targets]


def start(name, args, **kwargs):
    children[name] = sp.Popen(args, stdin=sp.DEVNULL, start_new_session=True, **kwargs)


def check():
    if stopping:
        raise SystemExit(0)
    for name, proc in children.items():
        if proc.poll() is not None:
            raise RuntimeError(f'{name} exited ({proc.returncode})')


def ready(name, probe):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        check()
        try:
            if probe():
                return
        except (ConnectionError, sp.TimeoutExpired, TimeoutError):
            pass
        time.sleep(0.2)
    raise RuntimeError(f'{name} startup timed out')


def port(number):
    with socket.create_connection(('127.0.0.1', number), timeout=1) as sock:
        return number != 5900 or sock.recv(4) == b'RFB '


def stop_all():
    # Let the browser flush its session while the X server is still alive.
    for proc in reversed(children.values()):
        if proc.poll() is None:
            proc.terminate()
            with suppress(sp.TimeoutExpired):
                proc.wait(timeout=5 if proc is children.get('Chromium') else 1)
        with suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
    children.clear()
    SECRET.unlink(missing_ok=True)


def serve(opt, executable, desktop):
    make_secret()
    size = f"{opt['window_width']}x{opt['window_height']}"
    canvas = '3840x2160' if opt['auto_window_size'] else size
    for stale in ('/tmp/.X0-lock', '/tmp/.X11-unix/X0'):
        Path(stale).unlink(missing_ok=True)
    start('Xvfb', ['Xvfb', DISPLAY, '-screen', '0', canvas + 'x24', '-nolisten', 'tcp',
                   '-auth', AUTH, '+extension', 'RANDR', '-noreset'])
    ready('Xvfb', lambda: sp.run(['xdpyinfo'], stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=2).returncode == 0)
    if canvas != size:
        # Set a real output mode once; subsequent changes are gateway events.
        from gateway import resize_desktop
        asyncio.run(resize_desktop(opt['window_width'], opt['window_height']))
    start('Fluxbox', ['fluxbox', '-rc', str(RUN / 'fluxbox.init')], **desktop)
    ready('Fluxbox', lambda: b'0x' in sp.check_output(['xprop', '-root', '_NET_SUPPORTING_WM_CHECK'], timeout=2))
    vnc = ['x11vnc', '-norc', '-display', DISPLAY, '-auth', AUTH, '-localhost', '-no6',
           '-rfbport', '5900', '-forever', '-shared', '-passwdfile', str(SECRET),
           '-noremote', '-novncconnect', '-nocmds', '-quiet']
    if opt['auto_window_size']:
        vnc.append('-xrandr')
    start('x11vnc', vnc)
    ready('x11vnc', lambda: port(5900))
    start('gateway', ['python3', '/opt/chromeha/gateway.py'])
    ready('gateway', lambda: port(6080))
    supervise_browser(opt, executable, desktop)


def browser_state(state, code=None):
    tmp = RUN / 'browser.tmp'
    tmp.write_text(json.dumps(dict(state=state, exit_code=code)))
    tmp.replace(RUN / 'browser.json')


def supervise_browser(opt, executable, desktop):
    restart = RUN / 'restart'
    failures = 0
    due = 0
    while not stopping:
        proc = children.get('Chromium')
        manual = restart.exists()
        if manual:
            restart.unlink(missing_ok=True)
            failures = 0
            due = 0
        if proc and (manual or proc.poll() is not None):
            children.pop('Chromium')
            if proc.poll() is None:
                browser_state('restarting')
                proc.terminate()
                with suppress(sp.TimeoutExpired):
                    proc.wait(timeout=6)
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            code = proc.wait()
            if not manual:
                failures = 1 if time.monotonic() - since > 120 else failures + 1
                due = time.monotonic() + 5 if failures < 3 else float('inf')
                print(f'Chromium exited ({code}); failure {failures}; keeping Ingress active')
                browser_state('failed' if failures >= 3 else 'retry', code)
        check_services = [p for name, p in children.items() if name != 'Chromium']
        if any(p.poll() is not None for p in check_services):
            raise RuntimeError('Desktop service stopped')
        if 'Chromium' not in children and time.monotonic() >= due:
            since = time.monotonic()
            browser_state('starting')
            try:
                start('Chromium', browser_args(opt, executable), **desktop)
            except OSError as exc:
                browser_state('failed', exc.errno)
                due = float('inf')
            ready_reported = False
        elif 'Chromium' in children and not ready_reported and time.monotonic() - since >= 4:
            if sp.run(['xdotool', 'search', '--onlyvisible', '--class', 'chromium'], stdout=sp.DEVNULL).returncode == 0:
                browser_state('running')
                ready_reported = True
        time.sleep(0.5)


def shutdown(*_):
    global stopping
    stopping = True


def main():
    os.umask(0o077)
    sys.path.insert(0, '/opt/chromeha')
    user = pwd.getpwnam('chrome')
    executable = shutil.which('chromium-browser') or shutil.which('chromium')
    if not executable or not user.pw_uid or os.geteuid() != 0:
        raise SystemExit('Expected root supervisor, non-root chrome and Chromium binary')
    opt = json.loads(Path('/opt/chromeha/config.json').read_text())['options']
    opt.update(json.loads(Path('/data/options.json').read_text()))
    if not re.fullmatch(r'[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*', opt['language']):
        raise SystemExit('Invalid language code')
    for url in [opt['start_url'], *opt['additional_urls']]:
        if not (url.lower().startswith(('http://', 'https://')) and urlsplit(url).hostname
                or url in ('about:blank', 'chrome://newtab/', 'chrome://newtab')):
            raise SystemExit('Invalid start URL; expected HTTP(S), about:blank or chrome://newtab/')
    migrate(opt, user)
    Path('/tmp/.X11-unix').mkdir(exist_ok=True)
    Path('/tmp/.X11-unix').chmod(0o1777)
    RUN.mkdir(exist_ok=True)
    os.chown(RUN, 0, user.pw_gid)
    RUN.chmod(0o710)
    Path(AUTH).unlink(missing_ok=True)
    Path(AUTH).touch(mode=0o600)
    sp.run(['xauth', '-q'], input=f'add {DISPLAY} . {secrets.token_hex(16)}\n', text=True, check=True)
    init = RUN / 'fluxbox.init'
    init.write_text('session.screen0.toolbar.visible: false\nsession.screen0.fullMaximization: true\n')
    for path in (Path(AUTH), init):
        os.chown(path, 0, user.pw_gid)
        path.chmod(0o640)
    # Do not pass Supervisor credentials or root environment to GUI processes.
    env = dict(PATH='/usr/local/bin:/usr/bin:/bin', HOME=user.pw_dir, USER='chrome', LOGNAME='chrome',
               DISPLAY=DISPLAY, XAUTHORITY=AUTH, LANG=opt['language'].replace('-', '_') + '.UTF-8',
               LANGUAGE=opt['language'], CHROME_USER_DATA_DIR=str(PROFILE))
    desktop = dict(env=env, cwd=user.pw_dir, user=user.pw_uid, group=user.pw_gid, extra_groups=[])
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    delay = 1
    while not stopping:
        since = time.monotonic()
        try:
            serve(opt, executable, desktop)
        except (RuntimeError, OSError, sp.SubprocessError) as error:
            print(f'Service failure: {error}')
        finally:
            stop_all()
        if time.monotonic() - since > 120:
            delay = 1
        if not stopping:
            print(f'Restarting display stack in {delay}s')
        for _ in range(delay):
            if stopping:
                return
            time.sleep(1)
        delay = min(30, delay * 2)


if __name__ == '__main__':
    main()
PY
