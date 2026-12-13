import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, AsyncMock
from aiohttp.test_utils import TestClient, TestServer
from chromium import gateway

H = {'X-ChromeHA': '1'}


class GatewayTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.files = self.root/'files'
        self.files.mkdir()
        self.app = lambda **kw: gateway.make_app({}, 'temporary', self.root, self.files, self.root, runtime=self.root, **kw)
        self.c = TestClient(TestServer(self.app(peer='127.0.0.1')))
        await self.c.start_server()
        self.addAsyncCleanup(self.c.close)

    async def test_ingress(self):
        async with TestClient(TestServer(self.app())) as direct:
            for endpoint in ['/api/status', '/websockify', '/api/files', '/index.html']:
                r = await direct.get(endpoint, headers={'X-Forwarded-For': gateway.SUPERVISOR})
                self.assertEqual(r.status, 403)
        self.assertEqual((await self.c.put('/api/tiles', json=[])).status, 403)
        r = await self.c.get('/api/status')
        self.assertEqual(r.headers['Cache-Control'], 'no-store')
        self.assertEqual((await r.json())['version'], '2.0.3')

    async def test_browser_recovery(self):
        url = '/api/restart'
        self.assertEqual((await self.c.post(url)).status, 403)
        self.assertEqual((await self.c.post(url, headers=H)).status, 503)
        (self.root/'browser.json').write_text(json.dumps(dict(state='failed', exit_code=-5)))
        self.assertEqual((await (await self.c.get('/api/status')).json())['browser']['exit_code'], -5)
        self.assertEqual((await self.c.post(url, headers=H)).status, 202)
        self.assertTrue((self.root/'restart').exists())
        self.assertEqual((await self.c.post(url, headers=H)).status, 429)

    async def test_browser_version(self):
        path = self.root / 'browser-version'
        self.assertIsNone(gateway.browser_version(path))
        path.write_text('unexpected output')
        self.assertIsNone(gateway.browser_version(path))
        path.write_text('Chromium 158.0.8127.107 Alpine Linux')
        with patch.object(gateway, 'CHROMIUM_VERSION', gateway.browser_version(path)):
            r = await self.c.get('/api/status')
            self.assertEqual((await r.json())['chromium_version'], '158.0.8127.107')

    async def test_supervisor_entry(self):
        cfg = json.loads((gateway.ROOT / 'config.json').read_text())
        # Supervisor already inserts the slash after the ingress token.
        prefix = '/api/hassio_ingress/example/'
        entry = prefix + cfg['ingress_entry']
        self.assertEqual(entry, prefix + 'index.html')
        response = await self.c.get(entry[len(prefix)-1:])
        self.assertEqual(response.status, 200)
        self.assertEqual(response.headers['X-ChromeHA-Version'], cfg['version'])
        self.assertIn('ui.js', await response.text())

    async def test_bookmarks(self):
        items = [dict(title='Дім', icon='', url='https://example.org/')]
        self.assertEqual((await self.c.put('/api/tiles', json=items, headers=H)).status, 200)
        for url in ('file:///etc/', 'https://user@example.org', 'javascript:void(0)'):
            r = await self.c.put('/api/tiles', json=[dict(items[0], url=url)], headers=H)
            self.assertEqual(r.status, 400)
        self.assertEqual(await (await self.c.get('/api/tiles')).json(), items)

    async def test_transfer(self):
        async def chunks():
            yield b'one'
            yield b'two'
        u = '/api/files?name=фото.jpg'
        self.assertEqual((await self.c.post(u, headers=H, data=chunks())).status, 201)
        self.assertEqual((await self.c.post(u, headers=H, data=b'no')).status, 409)
        r = await self.c.get(u)
        self.assertEqual(await r.read(), b'onetwo')
        self.assertIn('attachment', r.headers['Content-Disposition'])
        self.assertEqual((await self.c.delete(u, headers=H)).status, 200)
        with patch.object(gateway, 'MAX', 4):
            self.assertEqual((await self.c.post(u, headers=H, data=chunks())).status, 413)
        self.assertFalse(list(self.files.iterdir()))

    async def test_boundaries(self):
        (self.files/'link').symlink_to(self.root/'tiles.json')
        for name in ['link', '../file', '.secret', 'a/b', 'a.part']:
            self.assertGreaterEqual((await self.c.get('/api/files', params={'name': name})).status, 400)
        self.assertEqual(await (await self.c.get('/api/files')).json(), [])

    async def test_size(self):
        with patch.object(gateway, 'resize_desktop', new_callable=AsyncMock) as resize:
            r = await self.c.post('/api/resize', headers=H, json={'width': 400, 'height': 860})
            self.assertEqual(r.status, 200)
            resize.assert_awaited_once_with(640, 860)
            self.assertEqual((await self.c.post('/api/resize', headers=H, json=[])).status, 400)
