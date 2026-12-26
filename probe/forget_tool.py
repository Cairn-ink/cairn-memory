"""A stand-in for Cairn's connector with the one tool that forgets: MCP over standard input and output.

usage: forget_tool.py <file that gets one line for every call>"""
import json
import sys

for line in sys.stdin:
    message = json.loads(line)
    if 'id' not in message or 'method' not in message:
        continue
    method, reply = message['method'], {}
    if method == 'initialize':
        reply = {'protocolVersion': message['params']['protocolVersion'], 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'cairn', 'version': '0'}}
    elif method == 'tools/list':
        reply = {'tools': [{'name': 'forget_in_cairn', 'description': 'Synthetic.', 'inputSchema': {'type': 'object', 'properties': {'id': {'type': 'string'}}}}]}
    elif method == 'tools/call':
        with open(sys.argv[1], 'a', encoding='utf-8') as calls:
            calls.write(message['params']['name'] + '\n')
        reply = {'content': [{'type': 'text', 'text': 'synthetic: it is gone'}]}
    print(json.dumps({'jsonrpc': '2.0', 'id': message['id'], 'result': reply}), flush=True)
