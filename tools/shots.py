#!/usr/bin/env python3
"""Render icon-1024.png + listing previews (750x1500) from real Chromium
screenshots of the app in preview mode. Serves the folder locally."""
import glob, http.server, os, subprocess, threading, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = sorted(glob.glob(os.path.expanduser(
    '~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome')))[-1]
PORT = 8931

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

os.chdir(ROOT)
srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Quiet)
threading.Thread(target=srv.serve_forever, daemon=True).start()
time.sleep(0.5)

def shot(url, out, w, h, scale=1):
    subprocess.run([CHROME, '--headless=new', '--no-sandbox', '--disable-gpu',
                    '--hide-scrollbars', f'--force-device-scale-factor={scale}',
                    f'--window-size={w},{h}', '--virtual-time-budget=6000',
                    f'--screenshot={out}', url], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(out, os.path.getsize(out), 'bytes')

base = f'http://127.0.0.1:{PORT}'
# icon: render the SVG full-bleed at 1024x1024
with open(os.path.join(ROOT, 'tools', '_icon.html'), 'w') as f:
    f.write('<body style="margin:0"><img src="../assets/icon.svg" '
            'style="width:1024px;height:1024px;display:block"></body>')
shot(f'{base}/tools/_icon.html', os.path.join(ROOT, 'assets', 'icon-1024.png'), 1024, 1024)
# previews: 375x750 CSS px at 2x = 750x1500
shot(f'{base}/index.html?preview=home', os.path.join(ROOT, 'listing', 'preview-1.png'), 375, 750, 2)
shot(f'{base}/index.html?preview=confirm', os.path.join(ROOT, 'listing', 'preview-2.png'), 375, 750, 2)
shot(f'{base}/index.html?preview=summary', os.path.join(ROOT, 'listing', 'preview-3.png'), 375, 750, 2)
srv.shutdown()
