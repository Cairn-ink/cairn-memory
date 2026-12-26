"""Local stand-ins on 127.0.0.1: a model that answers with a fixed sentence, and a memory server
that accepts everything. Both record what arrived (times, paths, counts) and never keep text."""
import http.server
import json
import re
import threading
import time

T0 = time.time()
EVENTS = []
LOCK = threading.Lock()


def now():
    return round((time.time() - T0) * 1000)


def note(kind, **more):
    with LOCK:
        EVENTS.append({'t': now(), 'kind': kind, **more})


def since(t, kind=None):
    with LOCK:
        return [e for e in EVENTS if e['t'] >= t and (kind is None or e['kind'] == kind)]


class Base(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def body(self):
        n = int(self.headers.get('content-length') or 0)
        return self.rfile.read(n) if n else b''

    def send(self, status, value=None, kind='application/json'):
        data = b'' if value is None else (value if isinstance(value, bytes) else json.dumps(value).encode())
        self.send_response(status)
        self.send_header('content-type', kind)
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Model(Base):
    answers = 0
    delay = 0.0

    def do_GET(self):
        note('model-other', path=self.path.split('?')[0])
        self.send(404, {'type': 'error', 'error': {'type': 'not_found_error', 'message': 'not here'}})

    do_HEAD = do_GET

    def do_POST(self):
        raw = self.body()
        path = self.path.split('?')[0]
        try:
            req = json.loads(raw or b'{}')
        except ValueError:
            req = {}
        if path.endswith('/count_tokens'):
            return self.send(200, {'input_tokens': 10})
        if not path.endswith('/v1/messages'):
            note('model-other', path=path)
            return self.send(404, {'type': 'error', 'error': {'type': 'not_found_error', 'message': 'not here'}})
        Model.answers += 1
        note('model', main=bool(req.get('tools')), messages=len(req.get('messages') or []))
        time.sleep(Model.delay)
        text = f'Answer {Model.answers}: the blue kettle is on the second shelf.'
        head = {'id': f'msg_{Model.answers:06d}', 'type': 'message', 'role': 'assistant',
                'model': req.get('model', 'model'), 'stop_sequence': None}
        usage = {'input_tokens': 10, 'cache_creation_input_tokens': 0, 'cache_read_input_tokens': 0, 'output_tokens': 12}
        if not req.get('stream'):
            return self.send(200, {**head, 'content': [{'type': 'text', 'text': text}], 'stop_reason': 'end_turn', 'usage': usage})
        parts = [
            ('message_start', {'message': {**head, 'content': [], 'stop_reason': None, 'usage': {**usage, 'output_tokens': 1}}}),
            ('content_block_start', {'index': 0, 'content_block': {'type': 'text', 'text': ''}}),
            ('content_block_delta', {'index': 0, 'delta': {'type': 'text_delta', 'text': text}}),
            ('content_block_stop', {'index': 0}),
            ('message_delta', {'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}, 'usage': {'output_tokens': 12}}),
            ('message_stop', {})]
        self.send(200, b''.join(f'event: {n}\ndata: {json.dumps({"type": n, **d})}\n\n'.encode() for n, d in parts), 'text/event-stream')


class Memory(Base):
    delay = 0.0
    down = False  # every request fails
    paused = False  # paused on the website; each pause has its own number
    generation = 0

    def account(self):
        return 2 if (self.headers.get('authorization') or '').endswith('-2') else 1

    # Cairn's sign-in for the setup command, answered at once.
    GRANT = {'token_id': 'made-up-1', 'expires_at': '2030-01-01T00:00:00.000Z'}

    def sign_in(self, route):
        opaque = 'x' * 43
        return self.send(200, {
            'device-authorizations': {'request_id': 'made-up-1', 'device_code': opaque, 'user_code': 'ABCD-EFGH', 'expires_in': 600, 'interval': 1,
                                      'verification_uri': f'http://{self.headers.get("host")}/device'},
            'token': {**Memory.GRANT, 'access_token': 'not-a-real-token-from-setup', 'token_type': 'Bearer', 'scope': 'memory:capture memory:recall',
                      'delivery_receipt': opaque, 'ack_deadline': '2030-01-01T00:00:00.000Z'},
            'ack': {'delivered': True}, 'cancel': {}}.get(route, {}))

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/api/cli-auth/v1/credential':
            return self.send(200, {**Memory.GRANT, 'valid': True, 'scopes': ['memory:capture', 'memory:recall']})
        if path == '/api/memory/pause-state':
            note('pause-read')
            time.sleep(Memory.delay)
            if Memory.down:
                return self.send(503, {})
            return self.send(200, {'paused': Memory.paused, 'generation': Memory.generation, 'enforced': True})
        note('memory-other', path=path)
        self.send(404, {'error': 'not here'})

    do_DELETE = do_HEAD = do_GET

    def do_POST(self):
        raw = self.body()
        path = self.path.split('?')[0]
        try:
            req = json.loads(raw or b'{}')
        except ValueError:
            req = {}
        if path.startswith('/api/cli-auth/v1/'):
            return self.sign_in(path.rsplit('/', 1)[1])
        if Memory.down:
            return self.send(503, {})
        if path == '/api/memory/recall':
            note('recall', session=str(req.get('session_id'))[:8])
            time.sleep(Memory.delay)
            return self.send(200, {'memories': []})
        if path == '/api/memory/capture':
            msgs = req.get('messages') or []
            # Only the numbers of the made-up notes are kept, to see which turns arrived.
            numbers = [int(n) for m in msgs if m.get('role') == 'user' for n in re.findall(r'Synthetic note (\d+):', str(m.get('content')))]
            note('capture', session=str(req.get('session_id'))[:8], messages=len(msgs), roles=''.join(m.get('role', '?')[0] for m in msgs),
                 notes=numbers, account=self.account())
            time.sleep(Memory.delay)
            return self.send(200, {'duplicate': False, 'memoryCount': 1})
        if path == '/api/memory/telemetry':
            note('event', name=req.get('event'), version=req.get('version'), platform=req.get('platform'))
            return self.send(204)
        note('memory-other', path=path)
        self.send(404, {'error': 'not here'})


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def handle_error(self, *a):
        pass


def start():
    out = []
    for handler in (Model, Memory):
        s = Server(('127.0.0.1', 0), handler)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        out.append(s.server_address[1])
    return out
