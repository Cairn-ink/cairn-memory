# Takes only the Codex program out of a public archive, by byte ranges. Usage: part.py <url> <target file>
import io, os, sys, time, zipfile, urllib.request
UA = {'User-Agent': 'curl/8'}
class Remote(io.RawIOBase):
    def __init__(s, url):
        r = urllib.request.urlopen(urllib.request.Request(url, headers={**UA, 'Range': 'bytes=0-0'}), timeout=60); s.url = r.geturl(); s.size = int(r.headers['Content-Range'].split('/')[1]); s.pos = 0
    def seekable(s): return True
    def readable(s): return True
    def tell(s): return s.pos
    def seek(s, o, w=0): s.pos = o if w == 0 else s.pos + o if w == 1 else s.size + o; return s.pos
    def readinto(s, b):
        if s.pos >= s.size: return 0
        e = min(s.pos + len(b), s.size) - 1
        for left in (3, 2, 1, 0):
            # A long download is cut off now and then.
            try: d = urllib.request.urlopen(urllib.request.Request(s.url, headers={**UA, 'Range': f'bytes={s.pos}-{e}'}), timeout=120).read(); break
            except Exception as error:
                if not left: raise
                print('again:', type(error).__name__); time.sleep(5)
        b[:len(d)] = d; s.pos += len(d); return len(d)
url, target = sys.argv[1:3]; z = zipfile.ZipFile(io.BufferedReader(Remote(url), 8 << 20))
found = sorted((i for i in z.infolist() if 'codex' in i.filename.lower() and i.file_size > 20 << 20), key=lambda i: -i.file_size); print('inside', [(i.filename, i.file_size) for i in found[:6]])
exact = [i for i in found if i.filename.rsplit('/', 1)[-1].lower() in ('codex', 'codex.exe')]; chosen = (exact or found)[0]
os.makedirs(os.path.dirname(target), exist_ok=True)
with z.open(chosen) as a, open(target, 'wb') as b:
    while True:
        c = a.read(4 << 20)
        if not c: break
        b.write(c)
os.chmod(target, 0o755); print('PART', os.path.basename(url)[:90], os.path.getsize(target), 'bytes, mode in archive', oct(chosen.external_attr >> 16))
