"""Single-session ChromeHA ingress. Never serve profile data or arbitrary paths."""
import asyncio
import contextlib
import json
import os
import re
import secrets
import stat
import time
from pathlib import Path
from urllib.parse import quote, urlsplit

from aiohttp import web, WSMsgType

SUPERVISOR = '172.30.32.2'
MAX = 50 * 1024 * 1024
ROOT = Path(__file__).resolve().parent


def browser_version(path=ROOT / 'browser-version'):
    try:
        match = re.match(r'Chromium (\d+\.\d+\.\d+\.\d+)\b', path.read_text())
    except OSError:
        return None
    return match[1] if match else None


CHROMIUM_VERSION = browser_version()


def error(reason, code=400):
    return web.json_response({'error': reason}, status=code)


async def headers(request, response):
    if request.path == '/api/files' and 'Content-Disposition' in response.headers:
        response.headers.update({'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
        return
    response.headers.update({
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'X-ChromeHA-Version': '2.0.3',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' wss: ws:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
    })


def valid_name(name):
    return (name and not name.startswith('.') and name.isprintable()
            and len(name.encode()) <= 220 and '/' not in name and chr(92) not in name
            and not name.lower().endswith(('.crdownload', '.part')))


def valid_tile(row):
    if not isinstance(row, dict) or set(row) != {'title', 'url', 'icon'}:
        return False
    for k, length in [('title', 100), ('url', 2048), ('icon', 60)]:
        s = row[k]
        if not isinstance(s, str) or (k != 'icon' and not s.strip()) or not s.replace('\u200d', '').isprintable() or len(s) > length:
            return False
    url = urlsplit(row['url'])
    return (url.scheme in ('http', 'https') and url.hostname and url.username is None
            and chr(92) not in row['url'] and url.port != 0)


async def bridge(request):
    ws = web.WebSocketResponse(protocols=('binary',), heartbeat=30, max_msg_size=4194304)
    if not ws.can_prepare(request).ok:
        return error('Потрібен WebSocket', 400)
    reader, writer = await asyncio.wait_for(asyncio.open_connection('127.0.0.1', 5900), 4)

    async def to_vnc():
        async for message in ws:
            if message.type != WSMsgType.BINARY:
                break
            writer.write(message.data)
            await writer.drain()

    async def to_browser():
        while data := await reader.read(65536):
            await ws.send_bytes(data)

    tasks = []
    try:
        await ws.prepare(request)
        tasks = [asyncio.create_task(fn()) for fn in (to_vnc, to_browser)]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        writer.close()
        await asyncio.gather(*tasks, return_exceptions=True)
        await ws.close()
    return ws


async def command(*args):
    proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.DEVNULL)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), 4)
        return proc.returncode, out.decode(errors='replace')
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


async def resize_desktop(width, height):
    # Xvfb keeps a fixed output mode unless explicitly switched to a new one.
    size = f'{width}x{height}'
    rc, report = await command('xrandr', '--query')
    if rc:
        raise OSError('display unavailable')
    output = next(line.split()[0] for line in report.splitlines() if ' connected ' in line)
    if f'current {width} x {height},' not in report:
        if size not in report.split():
            await command('xrandr', '--newmode', size, '160.00', str(width), str(width+16),
                          str(width+32), str(width+80), str(height), str(height+3),
                          str(height+8), str(height+20))
            await command('xrandr', '--addmode', output, size)
        rc, _ = await command('xrandr', '--output', output, '--mode', size, '--fb', size)
        report = (await command('xrandr', '--query'))[1]
        if rc or f'current {width} x {height},' not in report:
            raise OSError('unsupported size')
    _, ids = await command('xdotool', 'search', '--onlyvisible', '--class', 'chromium')
    for wid in ids.split():
        if wid.isdecimal():
            await command('xdotool', 'windowmove', wid, '0', '0', 'windowsize', wid, str(width), str(height))


def stats():
    try:
        root = Path('/sys/fs/cgroup')
        mem = round(int((root/'memory.current').read_text()) / 1048576, 1)
        usage = int((root/'cpu.stat').read_text().split('usage_usec ')[1].split()[0])
        return mem, usage
    except (OSError, IndexError, ValueError):
        return None, None


def make_app(options, secret, data=Path('/data'), share=Path('/share/chromium'),
             novnc=Path('/usr/share/novnc'), peer=SUPERVISOR, runtime=Path('/run/chromeha')):
    tiles_file = data/'tiles.json'
    resize_lock = asyncio.Lock()
    uploads = asyncio.Semaphore(2)
    previous = (time.monotonic(), stats()[1])

    @web.middleware
    async def guard(request, handler):
        if request.remote != peer or request.headers.get('Sec-Fetch-Site') == 'cross-site':
            return error('Немає доступу', 403)
        if request.method not in ('GET', 'HEAD') and request.headers.get('X-ChromeHA') != '1':
            return error('Запит відхилено', 403)
        try:
            return await handler(request)
        except (ValueError, TypeError, RecursionError, UnicodeError):
            return error('Некоректні дані')
        except FileNotFoundError:
            return error('Не знайдено', 404)
        except FileExistsError:
            return error('Файл уже існує', 409)
        except (OSError, TimeoutError):
            return error('Сервіс тимчасово недоступний', 503)

    next_restart = 0

    async def restart(request):
        nonlocal next_restart
        if time.monotonic() < next_restart:
            return error('Зачекайте перед повторною спробою', 429)
        if not (runtime/'browser.json').is_file():
            return error('Запуск ще не завершено', 503)
        (runtime/'restart').touch(exist_ok=False)
        next_restart = time.monotonic() + 10
        return web.json_response({'queued': True}, status=202)


    async def status(request):
        nonlocal previous
        mem, usage = stats()
        now = time.monotonic()
        start, last = previous
        cpu = None
        if usage is not None and last is not None and now-start > .01:
            cpu = round((usage-last)/10000/(now-start), 1)
            previous = now, usage
        defaults = dict(quality='adaptive', show_home=True, auto_window_size=True,
                        language='uk', kiosk=False, incognito=False, refresh_seconds=0)
        public = {k: options.get(k, v) for k, v in defaults.items()}
        try:
            public['browser'] = json.loads((runtime/'browser.json').read_text())
        except (OSError, ValueError):
            public['browser'] = {'state': 'starting'}
        return web.json_response(dict(public, password=secret, version='2.0.3', chromium_version=CHROMIUM_VERSION, cpu=cpu, memory_mb=mem))

    async def resize(request):
        if not options.get('auto_window_size', True):
            return error('Фіксована роздільність', 409)
        obj = await request.json()
        if not isinstance(obj, dict) or any(type(obj.get(k)) is not int for k in ('width','height')):
            return error('Некоректний розмір')
        width = max(640, min(3840, obj['width']))
        height = max(480, min(2160, obj['height']))
        if resize_lock.locked():
            return error('Зміна розміру триває', 409)
        async with resize_lock:
            await resize_desktop(width, height)
        return web.json_response(dict(width=width, height=height))

    async def tiles(request):
        if request.method == 'PUT':
            items = await request.json()
            if not isinstance(items, list) or len(items) > 100 or not all(map(valid_tile, items)):
                return error('Перевірте назву, піктограму й адресу HTTP(S)')
            tmp = data/('.tiles-'+secrets.token_hex(12))
            with tmp.open('x') as f:
                json.dump(items, f)
            tmp.replace(tiles_file)
        return web.json_response(json.loads(tiles_file.read_text()) if tiles_file.exists() else [])

    app = web.Application(middlewares=[guard], client_max_size=256*1024)
    app.on_response_prepare.append(headers)
    app.router.add_get('/api/status', status)
    app.router.add_post('/api/resize', resize)
    app.router.add_get('/api/tiles', tiles)
    app.router.add_put('/api/tiles', tiles)
    app.router.add_get('/websockify', bridge)

    async def files(request):
        name = request.query.get('name')
        if name is None and request.method == 'GET':
            result = []
            for path in share.iterdir():
                if not valid_name(path.name):
                    continue
                with contextlib.suppress(FileNotFoundError):
                    st = path.lstat()
                    if stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                        result.append(dict(name=path.name, size=st.st_size, mtime=int(st.st_mtime)))
            return web.json_response(sorted(result, key=lambda f: -f['mtime']))
        if not valid_name(name):
            return error('Некоректне ім’я файлу')
        path = share/name
        if request.method == 'POST':
            if (request.content_length or 0) > MAX:
                return error('Максимум 50 МіБ', 413)
            async with uploads:
                tmp = share/('.upload-'+secrets.token_hex(16))
                size = 0
                try:
                    with tmp.open('xb') as f:
                        async for chunk in request.content.iter_chunked(65536):
                            size += len(chunk)
                            if size > MAX:
                                return error('Максимум 50 МіБ', 413)
                            await asyncio.to_thread(f.write, chunk)
                        os.fchmod(f.fileno(), 0o644)
                    os.link(tmp, path, follow_symlinks=False)
                finally:
                    tmp.unlink(missing_ok=True)
                return web.json_response(dict(name=name, size=size), status=201)
        st = path.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            return error('Не звичайний файл', 403)
        if request.method == 'DELETE':
            path.unlink()
            return web.json_response({'ok': True})
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                return error('Не звичайний файл', 403)
            response = web.StreamResponse(headers={
                'Content-Disposition': "attachment; filename*=UTF-8''" + quote(name),
                'Content-Type': 'application/octet-stream',
                'Content-Security-Policy': "sandbox; default-src 'none'",
            })
            await response.prepare(request)
            while chunk := await asyncio.to_thread(f.read, 65536):
                await response.write(chunk)
            return response

    for verb in ('GET', 'POST', 'DELETE'):
        app.router.add_route(verb, '/api/files', files)

    async def page(request):
        return web.FileResponse(ROOT/'web'/'index.html')

    app.router.add_post('/api/restart', restart)
    app.router.add_get('/', page)
    app.router.add_static('/novnc/', novnc)
    app.router.add_static('/', ROOT/'web')
    return app


if __name__ == '__main__':
    os.umask(0o077)
    options = json.loads(Path('/data/options.json').read_text())
    secret = Path('/run/chromeha/vnc.secret').read_text().strip()
    if not secret:
        raise SystemExit('VNC secret not ready')
    web.run_app(make_app(options, secret), host='0.0.0.0', port=6080, access_log=None)
